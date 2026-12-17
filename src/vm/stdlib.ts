import { Chunk, NO_LOC, OpCode, SourceLoc } from "./bytecode.js";
import {
  NumericValue,
  RuntimeError,
  asBigInt,
  asIndex,
  asNumber,
  dotProduct,
  execBinaryScalar,
  heapPop,
  heapPush,
  heapToSortedList,
  isNumVal,
  matDeterminant,
  matInverse,
  matTrace,
  matTranspose,
  toIterableItems,
  valueKey,
  valueToString,
  valuesEqual,
  zeroOfKind,
  cloneValue,
  commonNumericKind,
  compareOrdered,
  INT_MIN,
  INT_MAX,
  intResult,
  coerceToKind,
  promotedKind,
  createDeque,
  dequeAt,
  dequeClear,
  dequePopBack,
  dequePopFront,
  dequePushBack,
  dequePushFront,
} from "./ops.js";
import { FunctionProto, NativeFn, QStruct, QValue, V } from "./value.js";
import { loadAnalysisModule } from "./analysis.js";
import { PlotCallback, loadPlotModule } from "./plot.js";
import { solveLinearReal } from "./solver.js";

const native = (name: string, fn: NativeFn): QValue => ({
  kind: "NativeFunc",
  name,
  fn,
});

export type InvokeFn = (callee: QValue, args: readonly QValue[], loc: SourceLoc) => QValue;
export type FileReaderFn = (path: string) => string | undefined;
export type FileWriterFn = (path: string, content: string, append: boolean) => void;

function callFn(invoke: InvokeFn | undefined, fn: QValue, args: readonly QValue[], loc: SourceLoc): QValue {
  if (!invoke) throw new RuntimeError("VM callback invocation unavailable.", loc, "Fatal");
  return invoke(fn, args, loc);
}

function asBoolResult(v: QValue, loc: SourceLoc): boolean {
  if (v.kind !== "Boolean") {
    throw new RuntimeError(`Expected Boolean predicate result, got '${v.kind}'.`, loc, "ValueError");
  }
  return v.value;
}

function numArg(v: QValue | undefined, loc: SourceLoc): number {
  if (!v || !isNumVal(v)) throw new RuntimeError("Expected numeric argument.", loc);
  return asNumber(v);
}

function intArg(v: QValue | undefined, loc: SourceLoc): number {
  if (!v) throw new RuntimeError("Missing integer argument.", loc);
  return asIndex(v, loc);
}

function strArg(v: QValue | undefined, loc: SourceLoc): string {
  if (!v || v.kind !== "String") throw new RuntimeError("Expected String argument.", loc);
  return v.value;
}

function gcdInt(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function splitLines(text: string): QValue {
  const normalized = text.replace(/\r\n/g, "\n");
  const trimmedEnd = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (trimmedEnd.length === 0) {
    return { kind: "List", elements: [] };
  }
  return {
    kind: "List",
    elements: trimmedEnd.split("\n").map((line) => V.str(line)),
  };
}

function oneOfKind(kind: NumericValue["kind"] = "Double"): NumericValue {
  switch (kind) {
    case "Int": return V.int(1) as NumericValue;
    case "BigInt": return V.bigint(1n) as NumericValue;
    case "Float": return V.float(1) as NumericValue;
    case "Double": return V.double(1) as NumericValue;
    case "Complex": return V.complex(1, 0) as NumericValue;
  }
}

function isPrimeInt(n: number): boolean {
  if (n < 2) return false;
  if (n === 2 || n === 3) return true;
  if (n % 2 === 0 || n % 3 === 0) return false;
  for (let i = 5; i * i <= n; i += 6) {
    if (n % i === 0 || n % (i + 2) === 0) return false;
  }
  return true;
}

function realVecArg(v: QValue | undefined, fnName: string, loc: SourceLoc): number[] {
  if (!v || v.kind !== "Vector") {
    throw new RuntimeError(`${fnName} expects a Vector argument.`, loc, "ValueError");
  }
  if (v.data.some((el) => el.kind === "Complex")) {
    throw new RuntimeError(`${fnName} supports real vectors only.`, loc, "MathError");
  }
  return v.data.map((el) => asNumber(el as NumericValue));
}

function matrixRankReal(mat: Extract<QValue, { kind: "Matrix" }>, loc: SourceLoc): number {
  if (mat.data.some((el) => el.kind === "Complex")) {
    throw new RuntimeError("rank currently supports real matrices only.", loc, "MathError");
  }
  const rows = mat.rows;
  const cols = mat.cols;
  const a = Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, (_, c) => asNumber(mat.data[r * cols + c] as NumericValue))
  );
  let maxAbs = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const v = Math.abs(a[r][c]);
      if (v > maxAbs) maxAbs = v;
    }
  }
  if (maxAbs === 0) return 0;
  const tol = 1e-10 * Math.max(rows, cols) * maxAbs;

  let rank = 0;
  for (let col = 0; col < cols && rank < rows; col++) {
    let pivot = rank;
    for (let r = rank + 1; r < rows; r++) {
      if (Math.abs(a[r][col]) > Math.abs(a[pivot][col])) pivot = r;
    }
    if (Math.abs(a[pivot][col]) <= tol) continue;
    [a[rank], a[pivot]] = [a[pivot], a[rank]];
    const pv = a[rank][col];
    for (let r = rank + 1; r < rows; r++) {
      const f = a[r][col] / pv;
      for (let c = col; c < cols; c++) a[r][c] -= f * a[rank][c];
    }
    rank++;
  }
  return rank;
}

function matrixFrom2D(rowsData: number[][], rows: number, cols: number): QValue {
  const data: QValue[] = new Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const v = rowsData[r][c];
      data[r * cols + c] = V.double(Object.is(v, -0) ? 0 : v);
    }
  }
  return { kind: "Matrix", rows, cols, data };
}

function luDecomposeReal(
  mat: Extract<QValue, { kind: "Matrix" }>,
  loc: SourceLoc
): QValue {
  if (mat.rows !== mat.cols) {
    throw new RuntimeError(`lu requires a square matrix, got ${mat.rows}x${mat.cols}.`, loc, "MathError");
  }
  if (mat.data.some((el) => el.kind === "Complex")) {
    throw new RuntimeError("lu currently supports real matrices only.", loc, "MathError");
  }
  const n = mat.rows;
  const U = Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => asNumber(mat.data[r * n + c] as NumericValue))
  );
  const L: number[][] = Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => (r === c ? 1 : 0))
  );
  const P: number[][] = Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => (r === c ? 1 : 0))
  );

  for (let k = 0; k < n; k++) {
    let pivot = k;
    for (let r = k + 1; r < n; r++) {
      if (Math.abs(U[r][k]) > Math.abs(U[pivot][k])) pivot = r;
    }
    if (pivot !== k) {
      [U[k], U[pivot]] = [U[pivot], U[k]];
      [P[k], P[pivot]] = [P[pivot], P[k]];
      for (let c = 0; c < k; c++) {
        const tmp = L[k][c];
        L[k][c] = L[pivot][c];
        L[pivot][c] = tmp;
      }
    }
    let scale = 0;
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        const v = Math.abs(U[r][c]);
        if (v > scale) scale = v;
      }
    }
    if (scale === 0 || Math.abs(U[k][k]) <= 1e-12 * scale) continue;
    for (let i = k + 1; i < n; i++) {
      const factor = U[i][k] / U[k][k];
      L[i][k] = factor;
      U[i][k] = 0;
      for (let j = k + 1; j < n; j++) {
        U[i][j] -= factor * U[k][j];
      }
    }
  }

  return {
    kind: "Tuple",
    elements: [matrixFrom2D(P, n, n), matrixFrom2D(L, n, n), matrixFrom2D(U, n, n)],
  };
}

function qrDecomposeReal(
  mat: Extract<QValue, { kind: "Matrix" }>,
  loc: SourceLoc
): QValue {
  if (mat.data.some((el) => el.kind === "Complex")) {
    throw new RuntimeError("qr currently supports real matrices only.", loc, "MathError");
  }
  const m = mat.rows;
  const n = mat.cols;
  const k = Math.min(m, n);
  const Rfull = Array.from({ length: m }, (_, r) =>
    Array.from({ length: n }, (_, c) => asNumber(mat.data[r * n + c] as NumericValue))
  );
  const Qfull: number[][] = Array.from({ length: m }, (_, r) =>
    Array.from({ length: m }, (_, c) => (r === c ? 1 : 0))
  );

  for (let col = 0; col < k; col++) {
    let normSq = 0;
    for (let i = col; i < m; i++) normSq += Rfull[i][col] * Rfull[i][col];
    const normX = Math.sqrt(normSq);
    if (normX === 0) continue;

    const alpha = Rfull[col][col] >= 0 ? -normX : normX;
    const v = new Array<number>(m - col);
    v[0] = Rfull[col][col] - alpha;
    let vNormSq = v[0] * v[0];
    for (let i = col + 1; i < m; i++) {
      v[i - col] = Rfull[i][col];
      vNormSq += v[i - col] * v[i - col];
    }
    if (vNormSq === 0) continue;

    for (let j = col; j < n; j++) {
      let dot = 0;
      for (let i = col; i < m; i++) dot += v[i - col] * Rfull[i][j];
      const scale = (2 * dot) / vNormSq;
      for (let i = col; i < m; i++) Rfull[i][j] -= scale * v[i - col];
    }
    Rfull[col][col] = alpha;
    for (let i = col + 1; i < m; i++) Rfull[i][col] = 0;

    for (let r = 0; r < m; r++) {
      let dot = 0;
      for (let i = col; i < m; i++) dot += Qfull[r][i] * v[i - col];
      const scale = (2 * dot) / vNormSq;
      for (let i = col; i < m; i++) Qfull[r][i] -= scale * v[i - col];
    }
  }

  // Canonicalize R diagonal to be non-negative
  for (let i = 0; i < k; i++) {
    if (Rfull[i][i] < 0) {
      for (let j = i; j < n; j++) Rfull[i][j] = -Rfull[i][j];
      for (let r = 0; r < m; r++) Qfull[r][i] = -Qfull[r][i];
    }
  }

  const Q = Array.from({ length: m }, (_, r) => Qfull[r].slice(0, k));
  const R = Rfull.slice(0, k);
  return {
    kind: "Tuple",
    elements: [matrixFrom2D(Q, m, k), matrixFrom2D(R, k, n)],
  };
}

export function registerCollectionConstructors(globals: Map<string, QValue>): void {
  globals.set(
    "List",
    native("List", (args, callLoc) => {
      const src = args[0];
      const elements = src ? toIterableItems(src, callLoc).map(cloneValue) : [];
      const elemKind =
        src && (src.kind === "List" || src.kind === "Vector") && src.elemKind
          ? src.elemKind
          : elements.length > 0 && isNumVal(elements[0])
            ? elements[0].kind
            : undefined;
      return { kind: "List", elements, ...(elemKind ? { elemKind } : {}) };
    })
  );

  globals.set(
    "Set",
    native("Set", (args, callLoc) => {
      const elements = new Map<string, QValue>();
      if (args.length === 1) {
        for (const item of toIterableItems(args[0], callLoc)) {
          const copy = cloneValue(item);
          elements.set(valueKey(copy), copy);
        }
      }
      return { kind: "Set", elements };
    })
  );

  globals.set(
    "Map",
    native("Map", (args) => {
      const entries = new Map<string, { key: QValue; value: QValue }>();
      if (args.length === 1 && args[0].kind === "Map") {
        for (const [k, v] of args[0].entries) {
          entries.set(k, { key: cloneValue(v.key), value: cloneValue(v.value) });
        }
      }
      return { kind: "Map", entries };
    })
  );

  globals.set(
    "Deque",
    native("Deque", (args, callLoc) => ({
      kind: "Deque",
      deque: createDeque(args.length === 1 ? toIterableItems(args[0], callLoc).map(cloneValue) : []),
    }))
  );

  globals.set(
    "Heap",
    native("Heap", (args, callLoc) => {
      const elements: QValue[] = [];
      if (args.length === 1) {
        for (const item of toIterableItems(args[0], callLoc)) {
          heapPush(elements, cloneValue(item), callLoc);
        }
      }
      return { kind: "Heap", elements };
    })
  );
}

function makeErrorInitProto(withMessage: boolean): FunctionProto {
  const chunk = new Chunk();
  const msgKeyIdx = chunk.addConstant(V.str("message"));
  chunk.emitOpU16(OpCode.GET_LOCAL, 0, NO_LOC);
  if (withMessage) {
    chunk.emitOpU16(OpCode.GET_LOCAL, 1, NO_LOC);
  } else {
    chunk.emitConstant(V.str(""), NO_LOC);
  }
  chunk.emitOpU16(OpCode.SET_PROP, msgKeyIdx, NO_LOC);
  chunk.emitOp(OpCode.POP, NO_LOC);
  chunk.emitOp(OpCode.VOID, NO_LOC);
  chunk.emitOp(OpCode.RETURN, NO_LOC);

  return {
    name: "Error.init",
    arity: withMessage ? 1 : 0,
    hasParens: true,
    localCount: withMessage ? 2 : 1,
    chunk,
    upvalues: [],
  };
}

export function registerBuiltinErrors(globals: Map<string, QValue>): void {
  const fieldInit = makeErrorInitProto(false);
  const init0: QValue = { kind: "Function", proto: makeErrorInitProto(false), upvalues: [] };
  const init1: QValue = { kind: "Function", proto: makeErrorInitProto(true), upvalues: [] };

  globals.set("Error", { kind: "Trait", name: "Error" });

  for (const name of ["MathError", "BoundsError", "ValueError"]) {
    const struct: QStruct = {
      name,
      traits: new Set(["Error"]),
      fieldInit,
      methods: new Map<string, QValue>([
        ["init$()", init0],
        ["init$(String)", init1],
      ]),
      staticFields: new Map(),
      staticMethods: new Map(),
    };
    globals.set(name, { kind: "Struct", struct });
  }
}

export function loadBuiltinModule(
  name: string,
  globals: Map<string, QValue>,
  stdout: (text: string) => void,
  loc: SourceLoc,
  invoke?: InvokeFn,
  onPlot?: PlotCallback,
  readFile?: FileReaderFn,
  writeFile?: FileWriterFn,
): void {
  switch (name) {
    case "io": {
      const readText = (pathVal: QValue | undefined, callLoc: SourceLoc): string => {
        const filePath = strArg(pathVal, callLoc);
        if (!readFile) {
          throw new RuntimeError(
            "File reading is not available in this environment.",
            callLoc,
            "ValueError"
          );
        }
        let content: string | undefined;
        try {
          content = readFile(filePath);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new RuntimeError(`Failed to read '${filePath}': ${msg}`, callLoc, "ValueError");
        }
        if (content === undefined) {
          throw new RuntimeError(`File not found: '${filePath}'.`, callLoc, "ValueError");
        }
        return content.replace(/\r\n/g, "\n");
      };

      globals.set("print", native("print", (args) => { stdout(valueToString(args[0] ?? V.str(""))); return V.void; }));
      globals.set("println", native("println", (args) => { stdout(valueToString(args[0] ?? V.str("")) + "\n"); return V.void; }));
      globals.set("input", native("input", () => V.str("")));
      globals.set("readFile", native("readFile", (args, callLoc) => V.str(readText(args[0], callLoc))));
      globals.set("readLines", native("readLines", (args, callLoc) => splitLines(readText(args[0], callLoc))));
      globals.set(
        "fileExists",
        native("fileExists", (args, callLoc) => {
          const filePath = strArg(args[0], callLoc);
          if (!readFile) return V.bool(false);
          try {
            return V.bool(readFile(filePath) !== undefined);
          } catch {
            return V.bool(false);
          }
        })
      );
      const writeText = (pathVal: QValue | undefined, textVal: QValue | undefined, append: boolean, callLoc: SourceLoc): void => {
        const filePath = strArg(pathVal, callLoc);
        const text = strArg(textVal, callLoc);
        if (!writeFile) {
          throw new RuntimeError("File writing is not available in this environment.", callLoc, "ValueError");
        }
        try {
          writeFile(filePath, text, append);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new RuntimeError(`Failed to write '${filePath}': ${msg}`, callLoc, "ValueError");
        }
      };

      globals.set("writeFile", native("writeFile", (args, callLoc) => { writeText(args[0], args[1], false, callLoc); return V.void; }));
      globals.set("appendFile", native("appendFile", (args, callLoc) => { writeText(args[0], args[1], true, callLoc); return V.void; }));
      return;
    }

    case "math": {
      const pi = V.double(Math.PI);
      const tau = V.double(Math.PI * 2);
      globals.set("π", pi);
      globals.set("pi", pi);
      globals.set("e", V.double(Math.E));
      globals.set("τ", tau);
      globals.set("tau", tau);

      const u1 = (fnName: string, f: (x: number) => number) =>
        native(fnName, (args, callLoc) => V.double(f(numArg(args[0], callLoc))));

      globals.set("sin", u1("sin", Math.sin));
      globals.set("cos", u1("cos", Math.cos));
      globals.set("tan", u1("tan", Math.tan));

      const checkedLog = (fnName: string, f: (x: number) => number) =>
        native(fnName, (args, callLoc) => {
          const x = numArg(args[0], callLoc);
          if (!(x > 0)) {
            throw new RuntimeError(`${fnName}(${x}) is undefined for x <= 0.`, callLoc, "MathError");
          }
          return V.double(f(x));
        });

      const checkedArc = (fnName: string, f: (x: number) => number) =>
        native(fnName, (args, callLoc) => {
          const x = numArg(args[0], callLoc);
          if (!(x >= -1 && x <= 1)) {
            throw new RuntimeError(`${fnName}(${x}) requires input in [-1, 1].`, callLoc, "MathError");
          }
          return V.double(f(x));
        });
      globals.set("asin", checkedArc("asin", Math.asin));
      globals.set("acos", checkedArc("acos", Math.acos));
      globals.set("atan", u1("atan", Math.atan));
      globals.set("atan2", native("atan2", (args, callLoc) => V.double(Math.atan2(numArg(args[0], callLoc), numArg(args[1], callLoc)))));
      globals.set("sinh", u1("sinh", Math.sinh));
      globals.set("cosh", u1("cosh", Math.cosh));
      globals.set("tanh", u1("tanh", Math.tanh));

      globals.set("exp", u1("exp", Math.exp));
      globals.set("ln", checkedLog("ln", Math.log));
      globals.set("log10", checkedLog("log10", Math.log10));
      globals.set("log2", checkedLog("log2", Math.log2));
      globals.set("log", native("log", (args, callLoc) => {
        const x = numArg(args[0], callLoc);
        const base = numArg(args[1], callLoc);
        if (!(x > 0) || !(base > 0) || base === 1) {
          throw new RuntimeError(`Invalid arguments to log(${x}, ${base}).`, callLoc, "MathError");
        }
        return V.double(Math.log(x) / Math.log(base));
      }));

      globals.set("abs", native("abs", (args, callLoc) => {
        if (!args[0] || !isNumVal(args[0])) throw new RuntimeError("abs expects a numeric argument.", callLoc, "ValueError");
        return getBuiltinProp(args[0], "abs", callLoc);
      }));
      globals.set("sqrt", native("sqrt", (args, callLoc) => {
        if (!args[0] || !isNumVal(args[0])) throw new RuntimeError("sqrt expects a numeric argument.", callLoc, "ValueError");
        return getBuiltinProp(args[0], "sqrt", callLoc);
      }));
      globals.set("radians", u1("radians", (deg) => (deg * Math.PI) / 180));
      globals.set("degrees", u1("degrees", (rad) => (rad * 180) / Math.PI));

      const minMaxFn = (fnName: "min" | "max", pickSecond: (cmp: number) => boolean) =>
        native(fnName, (args, callLoc) => {
          const a = args[0];
          const b = args[1];
          if (!a || !b || !isNumVal(a) || !isNumVal(b) || a.kind === "Complex" || b.kind === "Complex") {
            throw new RuntimeError(`${fnName} expects two real numeric arguments.`, callLoc, "ValueError");
          }
          const target = promotedKind(a, b);
          const ca = coerceToKind(a, target, callLoc);
          const cb = coerceToKind(b, target, callLoc);
          return pickSecond(compareOrdered(ca, cb, callLoc)) ? cb : ca;
        });
      globals.set("min", minMaxFn("min", (cmp) => cmp > 0));
      globals.set("max", minMaxFn("max", (cmp) => cmp < 0));

      globals.set("floor", native("floor", (args, callLoc) => intResult(Math.floor(numArg(args[0], callLoc)), callLoc)));
      globals.set("ceil", native("ceil", (args, callLoc) => intResult(Math.ceil(numArg(args[0], callLoc)), callLoc)));
      globals.set("round", native("round", (args, callLoc) => {
        const x = numArg(args[0], callLoc);
        const rounded = x === 0 ? 0 : Math.sign(x) * Math.round(Math.abs(x));
        return intResult(rounded, callLoc);
      }));
      globals.set("gcd", native("gcd", (args, callLoc) => intResult(gcdInt(intArg(args[0], callLoc), intArg(args[1], callLoc)), callLoc)));
      globals.set(
        "lcm",
        native("lcm", (args, callLoc) => {
          const a = Math.abs(intArg(args[0], callLoc));
          const b = Math.abs(intArg(args[1], callLoc));
          if (a === 0 || b === 0) return V.int(0);
          return intResult((a / gcdInt(a, b)) * b, callLoc);
        })
      );
      globals.set("hypot", native("hypot", (args, callLoc) => V.double(Math.hypot(numArg(args[0], callLoc), numArg(args[1], callLoc)))));
      globals.set("clamp", native("clamp", (args, callLoc) => {
        const x = numArg(args[0], callLoc);
        const lo = numArg(args[1], callLoc);
        const hi = numArg(args[2], callLoc);
        if (lo > hi) throw new RuntimeError(`clamp bounds invalid: ${lo} > ${hi}.`, callLoc, "ValueError");
        return V.double(Math.min(Math.max(x, lo), hi));
      }));
      globals.set("sign", native("sign", (args, callLoc) => {
        const x = numArg(args[0], callLoc);
        return V.int(x > 0 ? 1 : x < 0 ? -1 : 0);
      }));
      globals.set("comb", native("comb", (args, callLoc) => {
        const n = intArg(args[0], callLoc);
        const k = intArg(args[1], callLoc);
        if (n < 0 || k < 0) throw new RuntimeError("comb requires non-negative integers.", callLoc, "MathError");
        if (k > n) return V.int(0);
        const r = Math.min(k, n - k);
        let acc = 1n;
        for (let i = 1; i <= r; i++) acc = (acc * BigInt(n - r + i)) / BigInt(i);
        if (acc > BigInt(INT_MAX)) {
          throw new RuntimeError(`Int overflow in comb(${n}, ${k}) (${acc}).`, callLoc, "MathError");
        }
        return V.int(Number(acc));
      }));
      globals.set("perm", native("perm", (args, callLoc) => {
        const n = intArg(args[0], callLoc);
        const k = intArg(args[1], callLoc);
        if (n < 0 || k < 0) throw new RuntimeError("perm requires non-negative integers.", callLoc, "MathError");
        if (k > n) return V.int(0);
        let acc = 1n;
        for (let i = 0; i < k; i++) {
          acc *= BigInt(n - i);
          if (acc > BigInt(INT_MAX)) {
            throw new RuntimeError(`Int overflow in perm(${n}, ${k}).`, callLoc, "MathError");
          }
        }
        return V.int(Number(acc));
      }));
      globals.set("isPrime", native("isPrime", (args, callLoc) => V.bool(isPrimeInt(intArg(args[0], callLoc)))));
      globals.set(
        "divmod",
        native("divmod", (args, callLoc) => {
          const a = args[0];
          const b = args[1];
          if (!a || !b || (a.kind !== "Int" && a.kind !== "BigInt") || (b.kind !== "Int" && b.kind !== "BigInt")) {
            throw new RuntimeError("divmod expects integer arguments.", callLoc, "ValueError");
          }
          if (a.kind === "BigInt" || b.kind === "BigInt") {
            const x = asBigInt(a);
            const y = asBigInt(b);
            if (y === 0n) throw new RuntimeError("Division by zero.", callLoc, "MathError");
            return { kind: "Tuple", elements: [V.bigint(x / y), V.bigint(x % y)] };
          }
          if (b.value === 0) throw new RuntimeError("Division by zero.", callLoc, "MathError");
          return {
            kind: "Tuple",
            elements: [intResult(Math.trunc(a.value / b.value), callLoc), V.int(a.value % b.value)],
          };
        })
      );
      return;
    }

    case "linalg":
      globals.set(
        "identity",
        native("identity", (args, callLoc) => {
          const n = intArg(args[0], callLoc);
          if (n <= 0) throw new RuntimeError(`Matrix size must be positive, got ${n}.`, callLoc, "MathError");
          const data: QValue[] = new Array(n * n);
          for (let r = 0; r < n; r++) {
            for (let c = 0; c < n; c++) data[r * n + c] = V.double(r === c ? 1 : 0);
          }
          return { kind: "Matrix", rows: n, cols: n, data };
        })
      );
      globals.set(
        "zeros",
        native("zeros", (args, callLoc) => {
          const rows = intArg(args[0], callLoc);
          const cols = intArg(args[1], callLoc);
          if (rows <= 0 || cols <= 0) throw new RuntimeError("Matrix dimensions must be positive.", callLoc, "MathError");
          return { kind: "Matrix", rows, cols, data: Array.from({ length: rows * cols }, () => V.double(0)) };
        })
      );
      globals.set(
        "ones",
        native("ones", (args, callLoc) => {
          const rows = intArg(args[0], callLoc);
          const cols = intArg(args[1], callLoc);
          if (rows <= 0 || cols <= 0) throw new RuntimeError("Matrix dimensions must be positive.", callLoc, "MathError");
          return { kind: "Matrix", rows, cols, data: Array.from({ length: rows * cols }, () => V.double(1)) };
        })
      );
      globals.set(
        "zeroVec",
        native("zeroVec", (args, callLoc) => {
          const n = intArg(args[0], callLoc);
          if (n < 0) throw new RuntimeError(`Vector size cannot be negative, got ${n}.`, callLoc, "MathError");
          return { kind: "Vector", data: Array.from({ length: n }, () => V.double(0)) };
        })
      );
      globals.set(
        "solve",
        native("solve", (args, callLoc) => {
          const mat = args[0];
          const vec = args[1];
          if (!mat || mat.kind !== "Matrix") {
            throw new RuntimeError("solve expects a Matrix as first argument.", callLoc, "ValueError");
          }
          if (!vec || vec.kind !== "Vector") {
            throw new RuntimeError("solve expects a Vector as second argument.", callLoc, "ValueError");
          }
          if (mat.data.some((el) => el.kind === "Complex") || vec.data.some((el) => el.kind === "Complex")) {
            throw new RuntimeError("solve currently supports real matrices and vectors only.", callLoc, "MathError");
          }
          const A: number[][] = Array.from({ length: mat.rows }, (_, r) =>
            Array.from({ length: mat.cols }, (_, c) => asNumber(mat.data[r * mat.cols + c] as NumericValue))
          );
          const b = vec.data.map((el) => asNumber(el as NumericValue));
          const x = solveLinearReal(A, b, callLoc);
          return { kind: "Vector", data: x.map((v) => V.double(v)), elemKind: "Double" };
        })
      );
      globals.set("linspace", native("linspace", (args, callLoc) => {
        const start = numArg(args[0], callLoc);
        const end = numArg(args[1], callLoc);
        const n = intArg(args[2], callLoc);
        if (n < 0) throw new RuntimeError(`linspace count cannot be negative, got ${n}.`, callLoc, "ValueError");
        if (n === 0) return { kind: "Vector", data: [], elemKind: "Double" };
        if (n === 1) return { kind: "Vector", data: [V.double(start)], elemKind: "Double" };
        const data: QValue[] = new Array(n);
        const step = (end - start) / (n - 1);
        for (let i = 0; i < n - 1; i++) data[i] = V.double(start + i * step);
        data[n - 1] = V.double(end);
        return { kind: "Vector", data, elemKind: "Double" };
      }));
      globals.set("diag", native("diag", (args, callLoc) => {
        const v = args[0];
        if (!v || v.kind !== "Vector") throw new RuntimeError("diag expects a Vector argument.", callLoc, "ValueError");
        const n = v.data.length;
        if (n === 0) throw new RuntimeError("Cannot construct a 0x0 diagonal matrix from an empty vector.", callLoc, "MathError");
        const data: QValue[] = new Array(n * n);
        for (let r = 0; r < n; r++) {
          for (let c = 0; c < n; c++) data[r * n + c] = r === c ? V.double(asNumber(v.data[r] as NumericValue)) : V.double(0);
        }
        return { kind: "Matrix", rows: n, cols: n, data };
      }));
      globals.set("outer", native("outer", (args, callLoc) => {
        const u = realVecArg(args[0], "outer", callLoc);
        const v = realVecArg(args[1], "outer", callLoc);
        if (u.length === 0 || v.length === 0) {
          throw new RuntimeError("outer product requires non-empty vectors.", callLoc, "MathError");
        }
        const data: QValue[] = new Array(u.length * v.length);
        for (let r = 0; r < u.length; r++) {
          for (let c = 0; c < v.length; c++) data[r * v.length + c] = V.double(u[r] * v[c]);
        }
        return { kind: "Matrix", rows: u.length, cols: v.length, data };
      }));
      globals.set("rank", native("rank", (args, callLoc) => {
        const mat = args[0];
        if (!mat || mat.kind !== "Matrix") throw new RuntimeError("rank expects a Matrix argument.", callLoc, "ValueError");
        return V.int(matrixRankReal(mat, callLoc));
      }));
      globals.set("lu", native("lu", (args, callLoc) => {
        const mat = args[0];
        if (!mat || mat.kind !== "Matrix") throw new RuntimeError("lu expects a Matrix argument.", callLoc, "ValueError");
        return luDecomposeReal(mat, callLoc);
      }));
      globals.set("qr", native("qr", (args, callLoc) => {
        const mat = args[0];
        if (!mat || mat.kind !== "Matrix") throw new RuntimeError("qr expects a Matrix argument.", callLoc, "ValueError");
        return qrDecomposeReal(mat, callLoc);
      }));
      return;

    case "analysis":
      loadAnalysisModule(globals, invoke);
      return;

    case "plot":
      loadPlotModule(globals, invoke, onPlot);
      return;

    case "stats": {
      const meanOf = (xs: number[], fnName: string, callLoc: SourceLoc): number => {
        if (xs.length === 0) throw new RuntimeError(`${fnName} requires a non-empty vector.`, callLoc, "MathError");
        let sum = 0;
        for (const x of xs) sum += x;
        return sum / xs.length;
      };
      const varianceOf = (xs: number[], ddof: number, fnName: string, callLoc: SourceLoc): number => {
        if (xs.length <= ddof) {
          throw new RuntimeError(`${fnName} requires at least ${ddof + 1} element(s).`, callLoc, "MathError");
        }
        const mu = meanOf(xs, fnName, callLoc);
        let acc = 0;
        for (const x of xs) acc += (x - mu) ** 2;
        return acc / (xs.length - ddof);
      };
      const quantileOf = (xs: number[], p: number, callLoc: SourceLoc): number => {
        if (xs.length === 0) throw new RuntimeError("quantile requires a non-empty vector.", callLoc, "MathError");
        if (p < 0 || p > 1 || Number.isNaN(p)) {
          throw new RuntimeError(`Quantile probability must be in [0, 1], got ${p}.`, callLoc, "MathError");
        }
        const sorted = [...xs].sort((a, b) => a - b);
        const pos = p * (sorted.length - 1);
        const lo = Math.floor(pos);
        const hi = Math.ceil(pos);
        return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
      };

      globals.set("mean", native("mean", (args, callLoc) => V.double(meanOf(realVecArg(args[0], "mean", callLoc), "mean", callLoc))));
      globals.set("median", native("median", (args, callLoc) => V.double(quantileOf(realVecArg(args[0], "median", callLoc), 0.5, callLoc))));
      globals.set("variance", native("variance", (args, callLoc) => V.double(varianceOf(realVecArg(args[0], "variance", callLoc), 0, "variance", callLoc))));
      globals.set("sampleVariance", native("sampleVariance", (args, callLoc) => V.double(varianceOf(realVecArg(args[0], "sampleVariance", callLoc), 1, "sampleVariance", callLoc))));
      globals.set("stddev", native("stddev", (args, callLoc) => V.double(Math.sqrt(varianceOf(realVecArg(args[0], "stddev", callLoc), 0, "stddev", callLoc)))));
      globals.set("quantile", native("quantile", (args, callLoc) => V.double(quantileOf(realVecArg(args[0], "quantile", callLoc), numArg(args[1], callLoc), callLoc))));
      globals.set("cov", native("cov", (args, callLoc) => {
        const u = realVecArg(args[0], "cov", callLoc);
        const v = realVecArg(args[1], "cov", callLoc);
        if (u.length === 0 || u.length !== v.length) {
          throw new RuntimeError("cov requires two non-empty vectors of equal length.", callLoc, "MathError");
        }
        const mu = meanOf(u, "cov", callLoc);
        const mv = meanOf(v, "cov", callLoc);
        let acc = 0;
        for (let i = 0; i < u.length; i++) acc += (u[i] - mu) * (v[i] - mv);
        return V.double(acc / u.length);
      }));
      globals.set("corr", native("corr", (args, callLoc) => {
        const u = realVecArg(args[0], "corr", callLoc);
        const v = realVecArg(args[1], "corr", callLoc);
        if (u.length === 0 || u.length !== v.length) {
          throw new RuntimeError("corr requires two non-empty vectors of equal length.", callLoc, "MathError");
        }
        const mu = meanOf(u, "corr", callLoc);
        const mv = meanOf(v, "corr", callLoc);
        let covAcc = 0, varU = 0, varV = 0;
        for (let i = 0; i < u.length; i++) {
          const du = u[i] - mu;
          const dv = v[i] - mv;
          covAcc += du * dv;
          varU += du * du;
          varV += dv * dv;
        }
        const denom = Math.sqrt(varU * varV);
        if (denom === 0) throw new RuntimeError("Cannot compute correlation for a constant vector.", callLoc, "MathError");
        return V.double(covAcc / denom);
      }));
      return;
    }

    case "random": {
      let state = (Date.now() ^ 0x9e3779b9) >>> 0;
      const nextUnit = (): number => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };

      globals.set("seed", native("seed", (args, callLoc) => {
        state = intArg(args[0], callLoc) >>> 0;
        return V.void;
      }));
      globals.set("rand", native("rand", () => V.double(nextUnit())));
      globals.set("randRange", native("randRange", (args, callLoc) => {
        const lo = numArg(args[0], callLoc);
        const hi = numArg(args[1], callLoc);
        if (lo > hi) throw new RuntimeError(`randRange bounds invalid: ${lo} > ${hi}.`, callLoc, "ValueError");
        return V.double(lo + nextUnit() * (hi - lo));
      }));
      globals.set("randInt", native("randInt", (args, callLoc) => {
        const lo = intArg(args[0], callLoc);
        const hi = intArg(args[1], callLoc);
        if (lo > hi) throw new RuntimeError(`randInt bounds invalid: ${lo} > ${hi}.`, callLoc, "ValueError");
        return V.int(lo + Math.floor(nextUnit() * (hi - lo + 1)));
      }));
      globals.set("randNormal", native("randNormal", (args, callLoc) => {
        const mean = numArg(args[0], callLoc);
        const std = numArg(args[1], callLoc);
        if (std < 0) throw new RuntimeError(`randNormal stddev cannot be negative, got ${std}.`, callLoc, "ValueError");
        let u1 = nextUnit();
        while (u1 === 0) u1 = nextUnit();
        const u2 = nextUnit();
        const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
        return V.double(mean + std * z);
      }));
      globals.set("randVec", native("randVec", (args, callLoc) => {
        const n = intArg(args[0], callLoc);
        if (n < 0) throw new RuntimeError(`randVec size cannot be negative, got ${n}.`, callLoc, "ValueError");
        return { kind: "Vector", data: Array.from({ length: n }, () => V.double(nextUnit())), elemKind: "Double" };
      }));
      return;
    }

    default:
      throw new RuntimeError(`Unknown built-in module '${name}'.`, loc);
  }
}

export function getBuiltinProp(obj: QValue, prop: string, loc: SourceLoc, invoke?: InvokeFn): QValue {
  // Optional<T> operations work on both None and any unwrapped T
  switch (prop) {
    case "isNone":
      return V.bool(obj.kind === "None");
    case "isSome":
      return V.bool(obj.kind !== "None");
    case "unwrap":
      return native("unwrap", () => {
        if (obj.kind === "None") {
          throw new RuntimeError("Called 'unwrap()' on 'None'.", loc, "ValueError");
        }
        return cloneValue(obj);
      });
    case "unwrapOr":
      return native("unwrapOr", (args) => (obj.kind === "None" ? (args[0] ? cloneValue(args[0]) : V.none) : cloneValue(obj)));
    case "toString":
      return V.str(valueToString(obj));
  }

  if (obj.kind === "Tuple" && prop === "length") {
    return V.int(obj.elements.length);
  }

  // Numerics
  if (isNumVal(obj)) {
    if (obj.kind === "Complex") {
      switch (prop) {
        case "re": return V.double(obj.re);
        case "im": return V.double(obj.im);
        case "abs": return V.double(Math.hypot(obj.re, obj.im));
        case "arg": return V.double(Math.atan2(obj.im, obj.re));
        case "conj": return V.complex(obj.re, -obj.im);
        case "sqrt": {
          const r = Math.hypot(obj.re, obj.im);
          const re = Math.sqrt((r + obj.re) / 2);
          const im = Math.sign(obj.im || 1) * Math.sqrt((r - obj.re) / 2);
          return V.complex(re, obj.im === 0 && obj.re >= 0 ? 0 : im);
        }
        case "toComplex": return obj;
      }
    } else {
      const n = asNumber(obj);
      switch (prop) {
        case "sqrt":
          if (n < 0) throw new RuntimeError("Cannot take real square root of negative number.", loc, "MathError");
          return V.double(Math.sqrt(n));
        case "abs":
          if (obj.kind === "BigInt") return V.bigint(obj.value < 0n ? -obj.value : obj.value);
          if (obj.kind === "Int") return intResult(Math.abs(obj.value), loc);
          if (obj.kind === "Float") return V.float(Math.abs(obj.value));
          return V.double(Math.abs(obj.value));
        case "toInt":
          if (obj.kind === "BigInt") {
            if (obj.value < BigInt(INT_MIN) || obj.value > BigInt(INT_MAX)) {
              throw new RuntimeError(`BigInt ${obj.value} out of 32-bit Int range.`, loc, "MathError");
            }
            return V.int(Number(obj.value));
          }
          return intResult(Math.trunc(n), loc);
        case "toBigInt": return V.bigint(asBigInt(obj));
        case "toFloat": return V.float(n);
        case "toDouble": return V.double(n);
        case "toComplex": return V.complex(n, 0);
      }
    }
  }

  // String
  if (obj.kind === "String") {
    switch (prop) {
      case "length": return V.int(obj.value.length);
      case "isEmpty": return V.bool(obj.value.length === 0);
      case "upper": return V.str(obj.value.toUpperCase());
      case "lower": return V.str(obj.value.toLowerCase());
      case "trim": return V.str(obj.value.trim());
      case "contains": return native("contains", (args) => V.bool(obj.value.includes(strArg(args[0], loc))));
      case "startsWith": return native("startsWith", (args) => V.bool(obj.value.startsWith(strArg(args[0], loc))));
      case "endsWith": return native("endsWith", (args) => V.bool(obj.value.endsWith(strArg(args[0], loc))));
      case "split":
        return native("split", (args) => ({
          kind: "List",
          elements: obj.value.split(strArg(args[0], loc)).map((s) => V.str(s)),
        }));
      case "lines":
        return splitLines(obj.value);
      case "toInt": {
        const s = obj.value.trim();
        if (!/^[+-]?\d+$/.test(s)) {
          throw new RuntimeError(`Cannot parse '${obj.value}' as Int.`, loc, "ValueError");
        }
        const n = Number(s);
        if (!Number.isInteger(n) || n < INT_MIN || n > INT_MAX) {
          throw new RuntimeError(`Integer '${obj.value}' is out of 32-bit Int range; use '.toBigInt'.`, loc, "ValueError");
        }
        return V.int(n);
      }
      case "toBigInt": {
        const s = obj.value.trim();
        if (!/^[+-]?\d+$/.test(s)) {
          throw new RuntimeError(`Cannot parse '${obj.value}' as BigInt.`, loc, "ValueError");
        }
        return V.bigint(BigInt(s));
      }
      case "toDouble": {
        const s = obj.value.trim();
        const n = s.length > 0 ? Number(s) : NaN;
        if (!Number.isFinite(n)) {
          throw new RuntimeError(`Cannot parse '${obj.value}' as Double.`, loc, "ValueError");
        }
        return V.double(n);
      }
      case "replace":
        return native("replace", (args, callLoc) =>
          V.str(obj.value.split(strArg(args[0], callLoc)).join(strArg(args[1], callLoc)))
        );
      case "indexOf":
        return native("indexOf", (args, callLoc) =>
          V.int(obj.value.indexOf(strArg(args[0], callLoc)))
        );
      case "trimStart": return V.str(obj.value.trimStart());
      case "trimEnd": return V.str(obj.value.trimEnd());
      case "repeat":
        return native("repeat", (args, callLoc) => {
          const n = intArg(args[0], callLoc);
          if (n < 0) throw new RuntimeError(`String.repeat count cannot be negative, got ${n}.`, callLoc, "ValueError");
          return V.str(obj.value.repeat(n));
        });
      case "padLeft":
        return native("padLeft", (args, callLoc) => V.str(obj.value.padStart(intArg(args[0], callLoc), strArg(args[1], callLoc))));
      case "padRight":
        return native("padRight", (args, callLoc) => V.str(obj.value.padEnd(intArg(args[0], callLoc), strArg(args[1], callLoc))));
    }
  }

  // Vector<T>
  if (obj.kind === "Vector") {
    switch (prop) {
      case "length":
        return V.int(obj.data.length);
      case "norm": {
        let sumSq = 0;
        for (const el of obj.data) {
          if (el.kind === "Complex") sumSq += el.re * el.re + el.im * el.im;
          else {
            const n = asNumber(el as NumericValue);
            sumSq += n * n;
          }
        }
        return V.double(Math.sqrt(sumSq));
      }
      case "sum": {
        if (obj.data.length === 0) return zeroOfKind(obj.elemKind);
        let acc = obj.data[0] as NumericValue;
        for (let i = 1; i < obj.data.length; i++) {
          acc = execBinaryScalar(OpCode.ADD, acc, obj.data[i] as NumericValue, loc);
        }
        return acc;
      }
      case "unit": {
        const normVal = getBuiltinProp(obj, "norm", loc);
        const norm = (normVal as Extract<QValue, { kind: "Double" }>).value;
        if (norm === 0) throw new RuntimeError("Cannot normalize a zero vector.", loc, "MathError");
        return {
          kind: "Vector",
          data: obj.data.map((el) =>
            el.kind === "Complex"
              ? V.complex(el.re / norm, el.im / norm)
              : V.double(asNumber(el as NumericValue) / norm)
          ),
        };
      }
      case "dot":
        return native("dot", (args) => {
          const other = args[0];
          if (!other || other.kind !== "Vector") {
            throw new RuntimeError("Vector.dot expects a Vector argument.", loc);
          }
          const res = dotProduct(obj, other, loc);
          return res.kind === "Complex" ? res : V.double(asNumber(res));
        });
      case "map":
        return native("map", (args) => {
          const mapped = obj.data.map((el) => callFn(invoke, args[0], [el], loc));
          const elemKind = mapped.length > 0 ? commonNumericKind(mapped, loc) : obj.elemKind;
          return { kind: "Vector", data: mapped, elemKind };
        });
      case "filter":
        return native("filter", (args) => ({
          kind: "Vector",
          data: obj.data.filter((el) => asBoolResult(callFn(invoke, args[0], [el], loc), loc)),
          elemKind: obj.elemKind,
        }));
      case "reduce":
        return native("reduce", (args) => {
          let acc = cloneValue(args[0]);
          for (const el of obj.data) acc = callFn(invoke, args[1], [acc, el], loc);
          return acc;
        });
      case "any":
        return native("any", (args) =>
          V.bool(obj.data.some((el) => asBoolResult(callFn(invoke, args[0], [el], loc), loc)))
        );
      case "all":
        return native("all", (args) =>
          V.bool(obj.data.every((el) => asBoolResult(callFn(invoke, args[0], [el], loc), loc)))
        );
      case "forEach":
        return native("forEach", (args) => {
          for (const el of obj.data) callFn(invoke, args[0], [el], loc);
          return V.void;
        });
      case "appending":
        return native("appending", (args) => ({
          kind: "Vector",
          data: [...obj.data, args[0]],
          elemKind: obj.elemKind,
        }));
      case "prod": {
        if (obj.data.length === 0) return oneOfKind(obj.elemKind);
        let acc = obj.data[0] as NumericValue;
        for (let i = 1; i < obj.data.length; i++) {
          acc = execBinaryScalar(OpCode.MUL, acc, obj.data[i] as NumericValue, loc);
        }
        return acc;
      }
      case "mean": {
        if (obj.data.length === 0) throw new RuntimeError("Cannot compute mean of an empty vector.", loc, "MathError");
        const sumVal = getBuiltinProp(obj, "sum", loc) as NumericValue;
        return execBinaryScalar(OpCode.DIV, sumVal, V.double(obj.data.length) as NumericValue, loc);
      }
      case "min": {
        if (obj.data.length === 0) throw new RuntimeError("Cannot compute min of an empty vector.", loc, "ValueError");
        let best = obj.data[0];
        for (let i = 1; i < obj.data.length; i++) {
          if (compareOrdered(obj.data[i], best, loc) < 0) best = obj.data[i];
        }
        return best;
      }
      case "max": {
        if (obj.data.length === 0) throw new RuntimeError("Cannot compute max of an empty vector.", loc, "ValueError");
        let best = obj.data[0];
        for (let i = 1; i < obj.data.length; i++) {
          if (compareOrdered(obj.data[i], best, loc) > 0) best = obj.data[i];
        }
        return best;
      }
      case "count":
        return native("count", (args) => {
          let n = 0;
          for (const el of obj.data) if (asBoolResult(callFn(invoke, args[0], [el], loc), loc)) n++;
          return V.int(n);
        });
      case "enumerate":
        return native("enumerate", () => ({
          kind: "List",
          elements: obj.data.map((el, i) => ({ kind: "Tuple", elements: [V.int(i), el] })),
        }));
      case "zip":
        return native("zip", (args, callLoc) => {
          const other = args[0];
          const otherItems = other?.kind === "Vector" ? other.data : other?.kind === "List" ? other.elements : undefined;
          if (!otherItems) {
            throw new RuntimeError("'Vector.zip' expects a Vector or List argument.", callLoc, "ValueError");
          }
          const len = Math.min(obj.data.length, otherItems.length);
          const elements: QValue[] = new Array(len);
          for (let i = 0; i < len; i++) {
            elements[i] = { kind: "Tuple", elements: [obj.data[i], cloneValue(otherItems[i])] };
          }
          return { kind: "List", elements };
        });
    }
  }

  // Matrix<T>
  if (obj.kind === "Matrix") {
    switch (prop) {
      case "rows": return V.int(obj.rows);
      case "cols": return V.int(obj.cols);
      case "T":
      case "transpose": return matTranspose(obj);
      case "trace": return matTrace(obj, loc);
      case "det": return matDeterminant(obj, loc);
      case "inv": return matInverse(obj, loc);
      case "map":
        return native("map", (args) => ({
          kind: "Matrix",
          rows: obj.rows,
          cols: obj.cols,
          data: obj.data.map((el) => callFn(invoke, args[0], [el], loc)),
        }));
    }
  }

  // List<T>
  if (obj.kind === "List") {
    switch (prop) {
      case "length": return V.int(obj.elements.length);
      case "isEmpty": return V.bool(obj.elements.length === 0);
      case "first": return obj.elements.length > 0 ? cloneValue(obj.elements[0]) : V.none;
      case "last": return obj.elements.length > 0 ? cloneValue(obj.elements[obj.elements.length - 1]) : V.none;
      case "push": return native("push", (args) => { obj.elements.push(cloneValue(args[0])); return V.void; });
      case "pop": return native("pop", () => obj.elements.pop() ?? V.none);
      case "contains": return native("contains", (args) => V.bool(obj.elements.some((e) => valuesEqual(e, args[0]))));
      case "reverse": return native("reverse", () => ({ kind: "List", elements: [...obj.elements].map(cloneValue).reverse(), ...(obj.elemKind ? { elemKind: obj.elemKind } : {}) }));
      case "map":
        return native("map", (args) => ({
          kind: "List",
          elements: obj.elements.map((el) => cloneValue(callFn(invoke, args[0], [cloneValue(el)], loc))),
        }));
      case "flatMap":
        return native("flatMap", (args) => {
          const out: QValue[] = [];
          for (const el of obj.elements) {
            const res = callFn(invoke, args[0], [cloneValue(el)], loc);
            if (res.kind !== "List") {
              throw new RuntimeError(`'flatMap' callback must return a List, got '${res.kind}'.`, loc, "ValueError");
            }
            for (const item of res.elements) out.push(cloneValue(item));
          }
          return { kind: "List", elements: out };
        });
      case "filter":
        return native("filter", (args) => ({
          kind: "List",
          elements: obj.elements
            .filter((el) => asBoolResult(callFn(invoke, args[0], [cloneValue(el)], loc), loc))
            .map(cloneValue),
          ...(obj.elemKind ? { elemKind: obj.elemKind } : {})
        }));
      case "reduce":
        return native("reduce", (args) => {
          let acc = cloneValue(args[0]);
          for (const el of obj.elements) acc = callFn(invoke, args[1], [acc, cloneValue(el)], loc);
          return acc;
        });
      case "any":
        return native("any", (args) =>
          V.bool(obj.elements.some((el) => asBoolResult(callFn(invoke, args[0], [cloneValue(el)], loc), loc)))
        );
      case "all":
        return native("all", (args) =>
          V.bool(obj.elements.every((el) => asBoolResult(callFn(invoke, args[0], [cloneValue(el)], loc), loc)))
        );
      case "find":
        return native("find", (args) => {
          for (const el of obj.elements) {
            if (asBoolResult(callFn(invoke, args[0], [cloneValue(el)], loc), loc)) {
              return cloneValue(el);
            }
          }
          return V.none;
        });
      case "forEach":
        return native("forEach", (args) => {
          for (const el of obj.elements) callFn(invoke, args[0], [cloneValue(el)], loc);
          return V.void;
        });
      case "appending":
        return native("appending", (args) => ({
          kind: "List",
          elements: [...obj.elements.map(cloneValue), cloneValue(args[0])],
          ...(obj.elemKind ? { elemKind: obj.elemKind } : {})
        }));
      case "concat":
        return native("concat", (args) => {
          const other = args[0];
          if (!other || other.kind !== "List") {
            throw new RuntimeError("'List.concat' expects a List argument.", loc, "ValueError");
          }
          return {
            kind: "List",
            elements: [...obj.elements.map(cloneValue), ...other.elements.map(cloneValue)],
            ...(obj.elemKind ? { elemKind: obj.elemKind } : {})
          };
        });
      case "sorted":
        return native("sorted", () => ({
          kind: "List",
          elements: [...obj.elements].sort((a, b) => compareOrdered(a, b, loc)).map(cloneValue),
          ...(obj.elemKind ? { elemKind: obj.elemKind } : {})
        }));
      case "sortedBy":
        return native("sortedBy", (args) => ({
          kind: "List",
          elements: [...obj.elements]
            .sort((a, b) => {
              if (asBoolResult(callFn(invoke, args[0], [cloneValue(a), cloneValue(b)], loc), loc)) return -1;
              if (asBoolResult(callFn(invoke, args[0], [cloneValue(b), cloneValue(a)], loc), loc)) return 1;
              return 0;
            })
            .map(cloneValue),
          ...(obj.elemKind ? { elemKind: obj.elemKind } : {})
        }));
      case "join":
        return native("join", (args, callLoc) =>
          V.str(obj.elements.map((el) => valueToString(el)).join(strArg(args[0], callLoc)))
        );
      case "indexOf":
        return native("indexOf", (args) => V.int(obj.elements.findIndex((e) => valuesEqual(e, args[0]))));
      case "insert":
        return native("insert", (args, callLoc) => {
          const idx = intArg(args[0], callLoc);
          if (idx < 0 || idx > obj.elements.length) {
            throw new RuntimeError(`Insert index ${idx} out of bounds (length ${obj.elements.length}).`, callLoc, "BoundsError");
          }
          obj.elements.splice(idx, 0, cloneValue(args[1]));
          return V.void;
        });
      case "removeAt":
        return native("removeAt", (args, callLoc) => {
          const idx = intArg(args[0], callLoc);
          if (idx < 0 || idx >= obj.elements.length) {
            throw new RuntimeError(`Index ${idx} out of bounds (length ${obj.elements.length}).`, callLoc, "BoundsError");
          }
          return obj.elements.splice(idx, 1)[0];
        });
      case "take":
        return native("take", (args, callLoc) => {
          const n = Math.max(0, intArg(args[0], callLoc));
          return { kind: "List", elements: obj.elements.slice(0, n).map(cloneValue), ...(obj.elemKind ? { elemKind: obj.elemKind } : {}) };
        });
      case "drop":
        return native("drop", (args, callLoc) => {
          const n = Math.max(0, intArg(args[0], callLoc));
          return { kind: "List", elements: obj.elements.slice(n).map(cloneValue), ...(obj.elemKind ? { elemKind: obj.elemKind } : {}) };
        });
      case "count":
        return native("count", (args) => {
          let n = 0;
          for (const el of obj.elements) if (asBoolResult(callFn(invoke, args[0], [cloneValue(el)], loc), loc)) n++;
          return V.int(n);
        });
      case "clear":
        return native("clear", () => { obj.elements.length = 0; return V.void; });
      case "enumerate":
        return native("enumerate", () => ({
          kind: "List",
          elements: obj.elements.map((el, i) => ({ kind: "Tuple", elements: [V.int(i), cloneValue(el)] })),
        }));
      case "zip":
        return native("zip", (args, callLoc) => {
          const other = args[0];
          const otherItems = other?.kind === "List" ? other.elements : other?.kind === "Vector" ? other.data : undefined;
          if (!otherItems) {
            throw new RuntimeError("'List.zip' expects a List or Vector argument.", callLoc, "ValueError");
          }
          const len = Math.min(obj.elements.length, otherItems.length);
          const elements: QValue[] = new Array(len);
          for (let i = 0; i < len; i++) {
            elements[i] = { kind: "Tuple", elements: [cloneValue(obj.elements[i]), cloneValue(otherItems[i])] };
          }
          return { kind: "List", elements };
        });
      case "unzip":
        return native("unzip", (_args, callLoc) => {
          const left: QValue[] = [];
          const right: QValue[] = [];
          for (const el of obj.elements) {
            if (el.kind !== "Tuple" || el.elements.length !== 2) {
              throw new RuntimeError("'List.unzip' requires 2-element tuple items.", callLoc, "ValueError");
            }
            left.push(cloneValue(el.elements[0]));
            right.push(cloneValue(el.elements[1]));
          }
          return {
            kind: "Tuple",
            elements: [
              { kind: "List", elements: left },
              { kind: "List", elements: right },
            ],
          };
        });
      case "sum": {
        if (obj.elements.length === 0) return zeroOfKind(obj.elemKind);
        let acc = obj.elements[0] as NumericValue;
        for (let i = 1; i < obj.elements.length; i++) {
          acc = execBinaryScalar(OpCode.ADD, acc, obj.elements[i] as NumericValue, loc);
        }
        return acc;
      }
      case "prod": {
        if (obj.elements.length === 0) return oneOfKind(obj.elemKind);
        let acc = obj.elements[0] as NumericValue;
        for (let i = 1; i < obj.elements.length; i++) {
          acc = execBinaryScalar(OpCode.MUL, acc, obj.elements[i] as NumericValue, loc);
        }
        return acc;
      }
      case "mean": {
        if (obj.elements.length === 0) {
          throw new RuntimeError("Cannot compute mean of an empty list.", loc, "MathError");
        }
        const sumVal = getBuiltinProp(obj, "sum", loc) as NumericValue;
        return execBinaryScalar(OpCode.DIV, sumVal, V.double(obj.elements.length) as NumericValue, loc);
      }
      case "min": {
        if (obj.elements.length === 0) return V.none;
        let best = obj.elements[0];
        for (let i = 1; i < obj.elements.length; i++) {
          if (compareOrdered(obj.elements[i], best, loc) < 0) best = obj.elements[i];
        }
        return cloneValue(best);
      }
      case "max": {
        if (obj.elements.length === 0) return V.none;
        let best = obj.elements[0];
        for (let i = 1; i < obj.elements.length; i++) {
          if (compareOrdered(obj.elements[i], best, loc) > 0) best = obj.elements[i];
        }
        return cloneValue(best);
      }
    }
  }

  // Set<T>
  if (obj.kind === "Set") {
    switch (prop) {
      case "length": return V.int(obj.elements.size);
      case "isEmpty": return V.bool(obj.elements.size === 0);
      case "add": return native("add", (args) => { const item = cloneValue(args[0]); obj.elements.set(valueKey(item), item); return V.void; });
      case "remove": return native("remove", (args) => V.bool(obj.elements.delete(valueKey(args[0]))));
      case "contains": return native("contains", (args) => V.bool(obj.elements.has(valueKey(args[0]))));
      case "map":
        return native("map", (args) => {
          const elements = new Map<string, QValue>();
          for (const item of obj.elements.values()) {
            const res = cloneValue(callFn(invoke, args[0], [cloneValue(item)], loc));
            elements.set(valueKey(res), res);
          }
          return { kind: "Set", elements };
        });
      case "filter":
        return native("filter", (args) => {
          const elements = new Map<string, QValue>();
          for (const [k, item] of obj.elements) {
            if (asBoolResult(callFn(invoke, args[0], [cloneValue(item)], loc), loc)) {
              elements.set(k, cloneValue(item));
            }
          }
          return { kind: "Set", elements };
        });
      case "any":
        return native("any", (args) => {
          for (const item of obj.elements.values()) {
            if (asBoolResult(callFn(invoke, args[0], [cloneValue(item)], loc), loc)) return V.bool(true);
          }
          return V.bool(false);
        });
      case "all":
        return native("all", (args) => {
          for (const item of obj.elements.values()) {
            if (!asBoolResult(callFn(invoke, args[0], [cloneValue(item)], loc), loc)) return V.bool(false);
          }
          return V.bool(true);
        });
      case "forEach":
        return native("forEach", (args) => {
          for (const item of obj.elements.values()) callFn(invoke, args[0], [cloneValue(item)], loc);
          return V.void;
        });
      case "count":
        return native("count", (args) => {
          let n = 0;
          for (const item of obj.elements.values()) {
            if (asBoolResult(callFn(invoke, args[0], [cloneValue(item)], loc), loc)) n++;
          }
          return V.int(n);
        });
      case "clear":
        return native("clear", () => { obj.elements.clear(); return V.void; });
    }
  }

  // Deque<T>
  if (obj.kind === "Deque") {
    switch (prop) {
      case "length": return V.int(obj.deque.size);
      case "isEmpty": return V.bool(obj.deque.size === 0);
      case "front": return obj.deque.size > 0 ? cloneValue(dequeAt(obj.deque, 0)) : V.none;
      case "back": return obj.deque.size > 0 ? cloneValue(dequeAt(obj.deque, obj.deque.size - 1)) : V.none;
      case "pushFront": return native("pushFront", (args) => { dequePushFront(obj.deque, cloneValue(args[0])); return V.void; });
      case "pushBack": return native("pushBack", (args) => { dequePushBack(obj.deque, cloneValue(args[0])); return V.void; });
      case "popFront": return native("popFront", () => dequePopFront(obj.deque) ?? V.none);
      case "popBack": return native("popBack", () => dequePopBack(obj.deque) ?? V.none);
      case "contains":
        return native("contains", (args) => {
          for (let i = 0; i < obj.deque.size; i++) {
            if (valuesEqual(dequeAt(obj.deque, i), args[0])) return V.bool(true);
          }
          return V.bool(false);
        });
      case "clear": return native("clear", () => { dequeClear(obj.deque); return V.void; });
    }
  }

  // Heap<T>
  if (obj.kind === "Heap") {
    switch (prop) {
      case "length": return V.int(obj.elements.length);
      case "isEmpty": return V.bool(obj.elements.length === 0);
      case "peek": return obj.elements.length > 0 ? cloneValue(obj.elements[0]) : V.none;
      case "push": return native("push", (args) => { heapPush(obj.elements, cloneValue(args[0]), loc); return V.void; });
      case "pop": return native("pop", () => heapPop(obj.elements, loc));
      case "toList": return native("toList", () => ({ kind: "List", elements: heapToSortedList(obj.elements.map(cloneValue), loc) }));
      case "clear": return native("clear", () => { obj.elements.length = 0; return V.void; });
    }
  }

  // Map<K, V>
  if (obj.kind === "Map") {
    switch (prop) {
      case "length": return V.int(obj.entries.size);
      case "isEmpty": return V.bool(obj.entries.size === 0);
      case "keys": return { kind: "List", elements: [...obj.entries.values()].map((e) => e.key).map(cloneValue) };
      case "values": return { kind: "List", elements: [...obj.entries.values()].map((e) => e.value).map(cloneValue) };
      case "get":
        return native("get", (args) => {
          const entry = obj.entries.get(valueKey(args[0]));
          return entry ? cloneValue(entry.value) : V.none;
        });
      case "remove":
        return native("remove", (args) => {
          const k = valueKey(args[0]);
          const entry = obj.entries.get(k);
          obj.entries.delete(k);
          return entry ? entry.value : V.none;
        });
      case "set":
        return native("set", (args) => {
          const k = cloneValue(args[0]);
          obj.entries.set(valueKey(k), { key: k, value: cloneValue(args[1]) });
          return V.void;
        });
      case "has":
        return native("has", (args) => V.bool(obj.entries.has(valueKey(args[0]))));
      case "clear": return native("clear", () => { obj.entries.clear(); return V.void; });
      case "entries":
        return {
          kind: "List",
          elements: [...obj.entries.values()].map((e) => ({
            kind: "Tuple",
            elements: [cloneValue(e.key), cloneValue(e.value)],
          })),
        };
    }
  }

  throw new RuntimeError(`Property '${prop}' does not exist on '${obj.kind}'.`, loc);
}
