import { QEDError } from "../core/diagnostics.js";
import { NO_LOC, NumericTag, OpCode, SourceLoc } from "./bytecode.js";
import { QDeque, QValue, V } from "./value.js";

export const APPROX_EPSILON = 1e-9;

export type BuiltinErrorKind = "Error" | "MathError" | "BoundsError" | "ValueError" | "Fatal";

export class RuntimeError extends QEDError {
  public readonly detail: string;

  constructor(
    message: string,
    public readonly loc: SourceLoc = NO_LOC,
    public readonly errorKind: BuiltinErrorKind = "Error"
  ) {
    super(
      "runtime",
      message,
      loc.line,
      loc.column,
      1,
      `Runtime error at ${loc.line}:${loc.column}: ${message}`
    );
    this.detail = message;
  }
}

export type NumericValue = Extract<
  QValue,
  { kind: "Int" | "BigInt" | "Float" | "Double" | "Complex" }
>;

const NUM_RANK: Record<NumericValue["kind"], number> = {
  Int: 0,
  BigInt: 1,
  Float: 2,
  Double: 3,
  Complex: 4,
};

export function isNumVal(v: QValue): v is NumericValue {
  return (
    v.kind === "Int" ||
    v.kind === "BigInt" ||
    v.kind === "Float" ||
    v.kind === "Double" ||
    v.kind === "Complex"
  );
}

export const INT_MIN = -2147483648;
export const INT_MAX = 2147483647;

export function intResult(n: number, loc: SourceLoc): NumericValue {
  if (!Number.isInteger(n) || n < INT_MIN || n > INT_MAX) {
    throw new RuntimeError(
      `Int overflow (${n}); use BigInt for larger integers.`,
      loc,
      "MathError"
    );
  }
  return V.int(n) as NumericValue;
}

export function zeroOfKind(kind: NumericValue["kind"] = "Double"): NumericValue {
  switch (kind) {
    case "Int": return V.int(0) as NumericValue;
    case "BigInt": return V.bigint(0n) as NumericValue;
    case "Float": return V.float(0) as NumericValue;
    case "Double": return V.double(0) as NumericValue;
    case "Complex": return V.complex(0, 0) as NumericValue;
  }
}

export function promotedKind(a: NumericValue, b: NumericValue): NumericValue["kind"] {
  if (
    (a.kind === "BigInt" && b.kind === "Float") ||
    (a.kind === "Float" && b.kind === "BigInt")
  ) {
    return "Double";
  }
  return NUM_RANK[a.kind] >= NUM_RANK[b.kind] ? a.kind : b.kind;
}

function promotedKindName(
  a: NumericValue["kind"],
  b: NumericValue["kind"]
): NumericValue["kind"] {
  if ((a === "BigInt" && b === "Float") || (a === "Float" && b === "BigInt")) {
    return "Double";
  }
  return NUM_RANK[a] >= NUM_RANK[b] ? a : b;
}

function vecElemKind(v: VecVal): NumericValue["kind"] {
  if (v.data.length > 0 && isNumVal(v.data[0])) return v.data[0].kind;
  return v.elemKind ?? "Double";
}

export function commonNumericKind(items: readonly QValue[], loc: SourceLoc): NumericValue["kind"] {
  if (items.length === 0) return "Double";
  let kind: NumericValue["kind"] = "Int";
  for (let i = 0; i < items.length; i++) {
    const el = items[i];
    if (!isNumVal(el)) {
      throw new RuntimeError(`Expected numeric element, got '${el.kind}'.`, loc);
    }
    kind = i === 0 ? el.kind : promotedKind({ kind, value: 0, re: 0, im: 0 } as NumericValue, el);
  }
  return kind;
}

export function asNumber(v: NumericValue): number {
  switch (v.kind) {
    case "Int":
    case "Float":
    case "Double":
      return v.value;
    case "BigInt":
      return Number(v.value);
    case "Complex":
      return v.re;
  }
}

export function asComplex(v: NumericValue): { re: number; im: number } {
  return v.kind === "Complex" ? { re: v.re, im: v.im } : { re: asNumber(v), im: 0 };
}

export function asBigInt(v: NumericValue): bigint {
  return v.kind === "BigInt" ? v.value : BigInt(Math.trunc(asNumber(v)));
}

export function asIndex(v: QValue, loc: SourceLoc): number {
  if (v.kind === "Int") return v.value;
  if (v.kind === "BigInt") return Number(v.value);
  throw new RuntimeError(`Expected integer index, got '${v.kind}'.`, loc);
}

export function coerceToKind(v: QValue, kind: NumericValue["kind"], loc: SourceLoc): NumericValue {
  if (!isNumVal(v)) throw new RuntimeError(`Expected numeric value, got '${v.kind}'.`, loc);
  if (v.kind === kind) return v;
  switch (kind) {
    case "Int": return V.int(asNumber(v)) as NumericValue;
    case "BigInt": return V.bigint(asBigInt(v)) as NumericValue;
    case "Float": return V.float(asNumber(v)) as NumericValue;
    case "Double": return V.double(asNumber(v)) as NumericValue;
    case "Complex": {
      const c = asComplex(v);
      return V.complex(c.re, c.im) as NumericValue;
    }
  }
}

export function castNumeric(v: QValue, tag: NumericTag, loc: SourceLoc): QValue {
  if (v.kind === "None") return v;
  if (v.kind === "Vector") {
    const elemKind =
      tag === NumericTag.Int ? "Int"
        : tag === NumericTag.BigInt ? "BigInt"
          : tag === NumericTag.Float ? "Float"
            : tag === NumericTag.Complex ? "Complex"
              : "Double";
    return { kind: "Vector", data: v.data.map((el) => castNumeric(el, tag, loc)), elemKind };
  }
  if (v.kind === "Matrix") {
    return {
      kind: "Matrix",
      rows: v.rows,
      cols: v.cols,
      data: v.data.map((el) => castNumeric(el, tag, loc)),
    };
  }
  if (v.kind === "List") {
    const elemKind =
      tag === NumericTag.Int ? "Int"
        : tag === NumericTag.BigInt ? "BigInt"
          : tag === NumericTag.Float ? "Float"
            : tag === NumericTag.Complex ? "Complex"
              : "Double";
    return v.elemKind === elemKind ? v : { kind: "List", elements: v.elements, elemKind };
  }
  if (!isNumVal(v)) {
    throw new RuntimeError(`Cannot convert '${v.kind}' to numeric type.`, loc);
  }
  switch (tag) {
    case NumericTag.Int: return V.int(asNumber(v));
    case NumericTag.BigInt: return V.bigint(asBigInt(v));
    case NumericTag.Float: return V.float(asNumber(v));
    case NumericTag.Double: return V.double(asNumber(v));
    case NumericTag.Complex: {
      const c = asComplex(v);
      return V.complex(c.re, c.im);
    }
  }
}

export function cloneValue(v: QValue): QValue {
  switch (v.kind) {
    case "List":
      return { kind: "List", elements: v.elements.map(cloneValue), ...(v.elemKind ? { elemKind: v.elemKind } : {}) };
    case "Deque":
      return { kind: "Deque", deque: createDeque(dequeToArray(v.deque).map(cloneValue)) };
    case "Heap":
      return { kind: "Heap", elements: v.elements.map(cloneValue) };
    case "Set": {
      const elements = new Map<string, QValue>();
      for (const [k, item] of v.elements) elements.set(k, cloneValue(item));
      return { kind: "Set", elements };
    }
    case "Map": {
      const entries = new Map<string, { key: QValue; value: QValue }>();
      for (const [k, entry] of v.entries) {
        entries.set(k, {
          key: cloneValue(entry.key),
          value: cloneValue(entry.value),
        });
      }
      return { kind: "Map", entries };
    }
    case "Vector":
      return { kind: "Vector", data: [...v.data], elemKind: v.elemKind };
    case "Matrix":
      return { kind: "Matrix", rows: v.rows, cols: v.cols, data: [...v.data] };
    case "Instance": {
      const fields = new Map<string, QValue>();
      for (const [k, val] of v.fields) fields.set(k, cloneValue(val));
      return { kind: "Instance", struct: v.struct, fields };
    }
    case "BoundMethod":
      return { kind: "BoundMethod", receiver: cloneValue(v.receiver), method: v.method };
    case "EnumValue": {
      const fields = new Map<string, QValue>();
      for (const [k, val] of v.fields) fields.set(k, cloneValue(val));
      return { kind: "EnumValue", enumType: v.enumType, variant: v.variant, fields };
    }
    case "Tuple":
      return { kind: "Tuple", elements: v.elements.map(cloneValue) };
    default:
      return v;
  }
}

export function valueToString(v: QValue, seen = new Set<QValue>()): string {
  switch (v.kind) {
    case "Int":
    case "Float":
    case "Double":
      return String(v.value);
    case "BigInt":
      return v.value.toString();
    case "Complex": {
      if (v.im === 0) return String(v.re);
      if (v.re === 0) return `${v.im}i`;
      return v.im < 0 ? `${v.re} - ${-v.im}i` : `${v.re} + ${v.im}i`;
    }
    case "Boolean":
      return v.value ? "true" : "false";
    case "String":
      return v.value;
    case "None":
      return "None";
    case "Void":
      return "Void";
    case "Vector":
      return `<${v.data.map((x) => valueToString(x, seen)).join(", ")}>`;
    case "Matrix": {
      const rows: string[] = [];
      for (let r = 0; r < v.rows; r++) {
        rows.push(
          v.data
            .slice(r * v.cols, (r + 1) * v.cols)
            .map((x) => valueToString(x, seen))
            .join(", ")
        );
      }
      return `<${rows.join("; ")}>`;
    }
    case "List":
      return `[${v.elements.map((x) => valueToString(x, seen)).join(", ")}]`;
    case "Set":
      return `{${[...v.elements.values()].map((x) => valueToString(x, seen)).join(", ")}}`;
    case "Map": {
      const pairs = [...v.entries.values()].map(
        (e) => `${valueToString(e.key, seen)}: ${valueToString(e.value, seen)}`
      );
      return `{${pairs.join(", ")}}`;
    }
    case "Deque":
      return `Deque([${dequeToArray(v.deque).map((x) => valueToString(x, seen)).join(", ")}])`;
    case "Heap":
      return `Heap([${heapToSortedList(v.elements).map((x) => valueToString(x, seen)).join(", ")}])`;
    case "BoundMethod":
      return `<bound method>`;
    case "Struct":
      return `<struct ${v.struct.name}>`;
    case "Trait":
      return `<trait ${v.name}>`;
    case "Enum":
      return `<enum ${v.enumType.name}>`;
    case "EnumValue": {
      if (v.fields.size === 0) return `${v.enumType.name}.${v.variant}`;
      const fields = [...v.fields.entries()]
        .map(([k, val]) => `${k}: ${valueToString(val, seen)}`)
        .join(", ");
      return `${v.enumType.name}.${v.variant} { ${fields} }`;
    }
    case "Instance": {
      if (v.struct.traits.has("Error")) {
        const msg = v.fields.get("message");
        if (msg?.kind === "String") {
          return msg.value ? `${v.struct.name}: ${msg.value}` : v.struct.name;
        }
      }
      if (seen.has(v)) return `${v.struct.name} { ... }`;
      seen.add(v);
      const fields = [...v.fields.entries()]
        .map(([k, val]) => `${k}: ${valueToString(val, seen)}`)
        .join(", ");
      seen.delete(v);
      return fields.length > 0 ? `${v.struct.name} { ${fields} }` : `${v.struct.name} {}`;
    }
    case "Tuple":
      return `(${v.elements.map((x) => valueToString(x, seen)).join(", ")})`;
    default:
      return `< ${v.kind}> `;
  }
}

export function valueKey(v: QValue): string {
  switch (v.kind) {
    case "Int":
    case "Float":
    case "Double":
      return `N:${Object.is(v.value, -0) ? 0 : v.value} `;
    case "BigInt":
      return `N:${v.value.toString()} `;
    case "Complex":
      return v.im === 0
        ? `N:${Object.is(v.re, -0) ? 0 : v.re} `
        : `C:${v.re},${v.im} `;
    case "String":
      return `S:${v.value} `;
    case "Boolean":
      return `B:${v.value} `;
    case "None":
      return "None";
    case "Tuple": return `T(${v.elements.map(valueKey).join(",")})`;
    case "Vector":
      return `V: [${v.data.map(valueKey).join(",")}]`;
    case "List":
      return `L: [${v.elements.map(valueKey).join(",")}]`;
    case "Instance": {
      const entries = [...v.fields.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, val]) => `${k}=${valueKey(val)} `)
        .join(",");
      return `I:${v.struct.name} {${entries} } `;
    }
    case "EnumValue": {
      const entries = [...v.fields.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, val]) => `${k}=${valueKey(val)} `)
        .join(",");
      return `E:${v.enumType.name}.${v.variant} {${entries} } `;
    }
    default:
      return `${v.kind}:${valueToString(v)} `;
  }
}

export function valuesEqual(a: QValue, b: QValue): boolean {
  if (a.kind === "None" && b.kind === "None") return true;
  if (isNumVal(a) && isNumVal(b)) {
    if (a.kind === "BigInt" && b.kind === "BigInt") return a.value === b.value;
    if (a.kind === "Complex" || b.kind === "Complex") {
      const ca = asComplex(a);
      const cb = asComplex(b);
      return ca.re === cb.re && ca.im === cb.im;
    }
    return asNumber(a) === asNumber(b);
  }
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "String":
      return a.value === (b as typeof a).value;
    case "Boolean":
      return a.value === (b as typeof a).value;
    case "Void":
      return true;
    case "Tuple":
      return (
        b.kind === "Tuple" &&
        a.elements.length === b.elements.length &&
        a.elements.every((el, i) => valuesEqual(el, b.elements[i]))
      );
    case "Vector": {
      const bv = b as typeof a;
      return a.data.length === bv.data.length && a.data.every((x, i) => valuesEqual(x, bv.data[i]));
    }
    case "Matrix": {
      const bm = b as typeof a;
      return (
        a.rows === bm.rows &&
        a.cols === bm.cols &&
        a.data.every((x, i) => valuesEqual(x, bm.data[i]))
      );
    }
    case "List": {
      const bl = b as typeof a;
      return (
        a.elements.length === bl.elements.length &&
        a.elements.every((x, i) => valuesEqual(x, bl.elements[i]))
      );
    }
    case "Deque": {
      const bd = b as typeof a;
      if (a.deque.size !== bd.deque.size) return false;
      for (let i = 0; i < a.deque.size; i++) {
        if (!valuesEqual(dequeAt(a.deque, i), dequeAt(bd.deque, i))) return false;
      }
      return true;
    }
    case "Set": {
      const bs = b as typeof a;
      if (a.elements.size !== bs.elements.size) return false;
      for (const k of a.elements.keys()) {
        if (!bs.elements.has(k)) return false;
      }
      return true;
    }
    case "Map": {
      const bm = b as typeof a;
      if (a.entries.size !== bm.entries.size) return false;
      for (const [k, entry] of a.entries) {
        const other = bm.entries.get(k);
        if (!other || !valuesEqual(entry.value, other.value)) return false;
      }
      return true;
    }
    case "Instance": {
      const bi = b as typeof a;
      if (a.struct !== bi.struct || a.fields.size !== bi.fields.size) return false;
      for (const [k, val] of a.fields) {
        const other = bi.fields.get(k);
        if (!other || !valuesEqual(val, other)) return false;
      }
      return true;
    }
    case "EnumValue": {
      const be = b as typeof a;
      if (a.enumType !== be.enumType || a.variant !== be.variant || a.fields.size !== be.fields.size) {
        return false;
      }
      for (const [k, val] of a.fields) {
        const other = be.fields.get(k);
        if (!other || !valuesEqual(val, other)) return false;
      }
      return true;
    }
    default:
      return a === b;
  }
}

export function compareOrdered(a: QValue, b: QValue, loc: SourceLoc): number {
  if (a.kind === "String" && b.kind === "String") {
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  }
  if (isNumVal(a) && isNumVal(b) && a.kind !== "Complex" && b.kind !== "Complex") {
    if (a.kind === "BigInt" && b.kind === "BigInt") {
      return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
    }
    const x = asNumber(a);
    const y = asNumber(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (a.kind === "Tuple" && b.kind === "Tuple" && a.elements.length === b.elements.length) {
    for (let i = 0; i < a.elements.length; i++) {
      const cmp = compareOrdered(a.elements[i], b.elements[i], loc);
      if (cmp !== 0) return cmp;
    }
    return 0;
  }
  throw new RuntimeError(`Cannot order '${a.kind}' and '${b.kind}'.`, loc);
}

export function heapPush(heap: QValue[], value: QValue, loc: SourceLoc): void {
  heap.push(value);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (compareOrdered(heap[i], heap[parent], loc) < 0) {
      [heap[i], heap[parent]] = [heap[parent], heap[i]];
      i = parent;
    } else {
      break;
    }
  }
}

export function heapPop(heap: QValue[], loc: SourceLoc): QValue {
  if (heap.length === 0) return V.none;
  const top = heap[0];
  const last = heap.pop()!;
  if (heap.length > 0) {
    heap[0] = last;
    let i = 0;
    while (true) {
      const left = 2 * i + 1;
      const right = 2 * i + 2;
      let smallest = i;
      if (left < heap.length && compareOrdered(heap[left], heap[smallest], loc) < 0) {
        smallest = left;
      }
      if (right < heap.length && compareOrdered(heap[right], heap[smallest], loc) < 0) {
        smallest = right;
      }
      if (smallest === i) break;
      [heap[i], heap[smallest]] = [heap[smallest], heap[i]];
      i = smallest;
    }
  }
  return top;
}

export function heapToSortedList(heap: readonly QValue[], loc: SourceLoc = NO_LOC): QValue[] {
  const copy = [...heap];
  const out: QValue[] = [];
  while (copy.length > 0) {
    out.push(heapPop(copy, loc));
  }
  return out;
}

export function createDeque(items: readonly QValue[] = []): QDeque {
  let cap = 8;
  while (cap < items.length) cap <<= 1;
  const buf = new Array<QValue | undefined>(cap);
  for (let i = 0; i < items.length; i++) buf[i] = items[i];
  return { buf, head: 0, size: items.length };
}

function growDeque(d: QDeque): void {
  const oldCap = d.buf.length;
  const mask = oldCap - 1;
  const nextBuf = new Array<QValue | undefined>(oldCap << 1);
  for (let i = 0; i < d.size; i++) {
    nextBuf[i] = d.buf[(d.head + i) & mask];
  }
  d.buf = nextBuf;
  d.head = 0;
}

export function dequeAt(d: QDeque, idx: number): QValue {
  return d.buf[(d.head + idx) & (d.buf.length - 1)]!;
}

export function dequeSet(d: QDeque, idx: number, val: QValue): void {
  d.buf[(d.head + idx) & (d.buf.length - 1)] = val;
}

export function dequePushBack(d: QDeque, val: QValue): void {
  if (d.size === d.buf.length) growDeque(d);
  d.buf[(d.head + d.size) & (d.buf.length - 1)] = val;
  d.size++;
}

export function dequePushFront(d: QDeque, val: QValue): void {
  if (d.size === d.buf.length) growDeque(d);
  d.head = (d.head - 1) & (d.buf.length - 1);
  d.buf[d.head] = val;
  d.size++;
}

export function dequePopFront(d: QDeque): QValue | undefined {
  if (d.size === 0) return undefined;
  const val = d.buf[d.head];
  d.buf[d.head] = undefined;
  d.head = (d.head + 1) & (d.buf.length - 1);
  d.size--;
  return val;
}

export function dequePopBack(d: QDeque): QValue | undefined {
  if (d.size === 0) return undefined;
  d.size--;
  const idx = (d.head + d.size) & (d.buf.length - 1);
  const val = d.buf[idx];
  d.buf[idx] = undefined;
  return val;
}

export function dequeClear(d: QDeque): void {
  d.buf = new Array<QValue | undefined>(8);
  d.head = 0;
  d.size = 0;
}

export function dequeToArray(d: QDeque): QValue[] {
  const out = new Array<QValue>(d.size);
  const mask = d.buf.length - 1;
  for (let i = 0; i < d.size; i++) out[i] = d.buf[(d.head + i) & mask]!;
  return out;
}

export function toIterableItems(v: QValue, loc: SourceLoc): QValue[] {
  switch (v.kind) {
    case "List":
      return [...v.elements]
    case "Deque":
      return dequeToArray(v.deque);
    case "Set":
      return [...v.elements.values()];
    case "Heap":
      return heapToSortedList(v.elements, loc);
    case "Vector":
      return [...v.data];
    case "Matrix": {
      const rows: QValue[] = [];
      for (let r = 0; r < v.rows; r++) {
        rows.push({ kind: "Vector", data: v.data.slice(r * v.cols, (r + 1) * v.cols) });
      }
      return rows;
    }
    case "Map":
      return [...v.entries.values()].map((e) => e.key);
    case "String":
      return [...v.value].map((ch) => V.str(ch));
    default:
      throw new RuntimeError(`Type '${v.kind}' is not iterable.`, loc);
  }
}

function complexPow(a: { re: number; im: number }, b: { re: number; im: number }): QValue {
  if (a.re === 0 && a.im === 0) {
    return b.re === 0 && b.im === 0 ? V.complex(1, 0) : V.complex(0, 0);
  }
  const r = Math.hypot(a.re, a.im);
  const theta = Math.atan2(a.im, a.re);
  const lnR = Math.log(r);
  const expRe = b.re * lnR - b.im * theta;
  const expIm = b.re * theta + b.im * lnR;
  const mag = Math.exp(expRe);
  return V.complex(mag * Math.cos(expIm), mag * Math.sin(expIm));
}

export function execFactorial(v: QValue, loc: SourceLoc): QValue {
  if (v.kind === "Int") {
    if (v.value < 0) throw new RuntimeError("Factorial is undefined for negative integers.", loc, "MathError");
    let acc = 1;
    for (let i = 2; i <= v.value; i++) {
      acc *= i;
      if (acc > INT_MAX) {
        throw new RuntimeError(
          `Int overflow in ${v.value}!; use BigInt for larger factorials.`,
          loc,
          "MathError"
        );
      }
    }
    return V.int(acc);
  }
  if (v.kind === "BigInt") {
    if (v.value < 0n) throw new RuntimeError("Factorial is undefined for negative integers.", loc, "MathError");
    let acc = 1n;
    for (let i = 2n; i <= v.value; i++) acc *= i;
    return V.bigint(acc);
  }
  throw new RuntimeError(`Factorial requires an integer, got '${v.kind}'.`, loc);
}

export function negateValue(a: QValue, loc: SourceLoc): QValue {
  switch (a.kind) {
    case "Int": return intResult(-a.value, loc);
    case "BigInt": return V.bigint(-a.value);
    case "Float": return V.float(-a.value);
    case "Double": return V.double(-a.value);
    case "Complex": return V.complex(-a.re, -a.im);
    case "Vector": return { kind: "Vector", data: a.data.map((x) => negateValue(x, loc)), elemKind: a.elemKind };
    case "Matrix": return { kind: "Matrix", rows: a.rows, cols: a.cols, data: a.data.map((x) => negateValue(x, loc)) };
    default:
      throw new RuntimeError(`Cannot negate '${a.kind}'.`, loc);
  }
}

export function execBinaryScalar(op: OpCode, a: NumericValue, b: NumericValue, loc: SourceLoc): NumericValue {
  if (
    op === OpCode.INT_DIV ||
    op === OpCode.MOD ||
    op === OpCode.BIT_AND ||
    op === OpCode.BIT_OR ||
    op === OpCode.BIT_XOR ||
    op === OpCode.SHL ||
    op === OpCode.SHR
  ) {
    if (a.kind === "BigInt" || b.kind === "BigInt") {
      const x = asBigInt(a);
      const y = asBigInt(b);
      switch (op) {
        case OpCode.INT_DIV:
          if (y === 0n) throw new RuntimeError("Division by zero.", loc, "MathError");
          return V.bigint(x / y) as NumericValue;
        case OpCode.MOD:
          if (y === 0n) throw new RuntimeError("Modulo by zero.", loc, "MathError");
          return V.bigint(x % y) as NumericValue;
        case OpCode.BIT_AND: return V.bigint(x & y) as NumericValue;
        case OpCode.BIT_OR: return V.bigint(x | y) as NumericValue;
        case OpCode.BIT_XOR: return V.bigint(x ^ y) as NumericValue;
        case OpCode.SHL: return V.bigint(x << y) as NumericValue;
        case OpCode.SHR: return V.bigint(x >> y) as NumericValue;
      }
    }
    const x = asNumber(a);
    const y = asNumber(b);
    switch (op) {
      case OpCode.INT_DIV:
        if (y === 0) throw new RuntimeError("Division by zero.", loc, "MathError");
        return intResult(Math.trunc(x / y), loc);
      case OpCode.MOD:
        if (y === 0) throw new RuntimeError("Modulo by zero.", loc, "MathError");
        return V.int(x % y) as NumericValue;
      case OpCode.BIT_AND: return V.int(x & y) as NumericValue;
      case OpCode.BIT_OR: return V.int(x | y) as NumericValue;
      case OpCode.BIT_XOR: return V.int(x ^ y) as NumericValue;
      case OpCode.SHL: return V.int(x << y) as NumericValue;
      case OpCode.SHR: return V.int(x >> y) as NumericValue;
    }
  }

  const target = promotedKind(a, b);

  if (op === OpCode.DIV) {
    if (target === "Complex") {
      const ca = asComplex(a);
      const cb = asComplex(b);
      const denom = cb.re * cb.re + cb.im * cb.im;
      if (denom === 0) throw new RuntimeError("Division by zero.", loc, "MathError");
      return V.complex(
        (ca.re * cb.re + ca.im * cb.im) / denom,
        (ca.im * cb.re - ca.re * cb.im) / denom
      ) as NumericValue;
    }
    const x = asNumber(a);
    const y = asNumber(b);
    if (y === 0) throw new RuntimeError("Division by zero.", loc, "MathError");
    return (target === "Float" ? V.float(x / y) : V.double(x / y)) as NumericValue;
  }

  if (target === "Complex") {
    const ca = asComplex(a);
    const cb = asComplex(b);
    switch (op) {
      case OpCode.ADD: return V.complex(ca.re + cb.re, ca.im + cb.im) as NumericValue;
      case OpCode.SUB: return V.complex(ca.re - cb.re, ca.im - cb.im) as NumericValue;
      case OpCode.MUL:
        return V.complex(ca.re * cb.re - ca.im * cb.im, ca.re * cb.im + ca.im * cb.re) as NumericValue;
      case OpCode.POW: return complexPow(ca, cb) as NumericValue;
    }
  }

  if (target === "BigInt") {
    const x = asBigInt(a);
    const y = asBigInt(b);
    switch (op) {
      case OpCode.ADD: return V.bigint(x + y) as NumericValue;
      case OpCode.SUB: return V.bigint(x - y) as NumericValue;
      case OpCode.MUL: return V.bigint(x * y) as NumericValue;
      case OpCode.POW:
        if (y < 0n) throw new RuntimeError("BigInt exponent cannot be negative.", loc, "MathError");
        return V.bigint(x ** y) as NumericValue;
    }
  }

  const x = asNumber(a);
  const y = asNumber(b);
  if (target === "Int" && op === OpCode.POW && y < 0) {
    throw new RuntimeError(
      `Negative exponent (${y}) on Int; use a Double base (e.g. ${x}.0 ** ${y}).`,
      loc,
      "MathError"
    );
  }
  const res =
    op === OpCode.ADD ? x + y
      : op === OpCode.SUB ? x - y
        : op === OpCode.MUL ? x * y
          : x ** y;

  if (target === "Int") return intResult(res, loc);
  if (target === "Float") return V.float(res) as NumericValue;
  return V.double(res) as NumericValue;
}

type VecVal = Extract<QValue, { kind: "Vector" }>;
type MatVal = Extract<QValue, { kind: "Matrix" }>;

export function dotProduct(a: VecVal, b: VecVal, loc: SourceLoc): NumericValue {
  if (a.data.length !== b.data.length) {
    throw new RuntimeError(
      `Vector dimension mismatch: ${a.data.length} vs ${b.data.length}.`,
      loc, "MathError"
    );
  }
  if (a.data.length === 0) {
    return zeroOfKind(promotedKindName(vecElemKind(a), vecElemKind(b)));
  }
  let acc = execBinaryScalar(OpCode.MUL, a.data[0] as NumericValue, b.data[0] as NumericValue, loc);
  for (let i = 1; i < a.data.length; i++) {
    const prod = execBinaryScalar(OpCode.MUL, a.data[i] as NumericValue, b.data[i] as NumericValue, loc);
    acc = execBinaryScalar(OpCode.ADD, acc, prod, loc);
  }
  return acc;
}

export function crossProduct(a: VecVal, b: VecVal, loc: SourceLoc): VecVal {
  if (a.data.length !== 3 || b.data.length !== 3) {
    throw new RuntimeError(
      `Cross product requires 3D vectors, got dimensions ${a.data.length} and ${b.data.length}.`,
      loc, "MathError"
    );
  }
  const [a0, a1, a2] = a.data as NumericValue[];
  const [b0, b1, b2] = b.data as NumericValue[];
  const c0 = execBinaryScalar(OpCode.SUB, execBinaryScalar(OpCode.MUL, a1, b2, loc), execBinaryScalar(OpCode.MUL, a2, b1, loc), loc);
  const c1 = execBinaryScalar(OpCode.SUB, execBinaryScalar(OpCode.MUL, a2, b0, loc), execBinaryScalar(OpCode.MUL, a0, b2, loc), loc);
  const c2 = execBinaryScalar(OpCode.SUB, execBinaryScalar(OpCode.MUL, a0, b1, loc), execBinaryScalar(OpCode.MUL, a1, b0, loc), loc);
  return { kind: "Vector", data: [c0, c1, c2] };
}

export function matMul(a: MatVal, b: MatVal, loc: SourceLoc): MatVal {
  if (a.cols !== b.rows) {
    throw new RuntimeError(
      `Matrix multiplication dimension mismatch: (${a.rows}x${a.cols}) * (${b.rows}x${b.cols}).`,
      loc, "MathError"
    );
  }
  const data: QValue[] = new Array(a.rows * b.cols);
  for (let r = 0; r < a.rows; r++) {
    for (let c = 0; c < b.cols; c++) {
      let acc = execBinaryScalar(
        OpCode.MUL,
        a.data[r * a.cols] as NumericValue,
        b.data[c] as NumericValue,
        loc
      );
      for (let k = 1; k < a.cols; k++) {
        const prod = execBinaryScalar(
          OpCode.MUL,
          a.data[r * a.cols + k] as NumericValue,
          b.data[k * b.cols + c] as NumericValue,
          loc
        );
        acc = execBinaryScalar(OpCode.ADD, acc, prod, loc);
      }
      data[r * b.cols + c] = acc;
    }
  }
  return { kind: "Matrix", rows: a.rows, cols: b.cols, data };
}

export function matTranspose(m: MatVal): MatVal {
  const data: QValue[] = new Array(m.rows * m.cols);
  for (let r = 0; r < m.rows; r++) {
    for (let c = 0; c < m.cols; c++) {
      data[c * m.rows + r] = m.data[r * m.cols + c];
    }
  }
  return { kind: "Matrix", rows: m.cols, cols: m.rows, data };
}

export function matTrace(m: MatVal, loc: SourceLoc): QValue {
  if (m.rows !== m.cols) {
    throw new RuntimeError(`Trace requires a square matrix, got ${m.rows}x${m.cols}.`, loc, "MathError");
  }
  let acc = m.data[0] as NumericValue;
  for (let i = 1; i < m.rows; i++) {
    acc = execBinaryScalar(OpCode.ADD, acc, m.data[i * m.cols + i] as NumericValue, loc);
  }
  return acc;
}

function bareissDet(a: bigint[][]): bigint {
  const n = a.length;
  if (n === 0) return 1n;
  let sign = 1n;
  let prev = 1n;
  for (let k = 0; k < n - 1; k++) {
    if (a[k][k] === 0n) {
      const swapRow = a.findIndex((row, i) => i > k && row[k] !== 0n);
      if (swapRow < 0) return 0n;
      [a[k], a[swapRow]] = [a[swapRow], a[k]];
      sign = -sign;
    }
    for (let i = k + 1; i < n; i++) {
      for (let j = k + 1; j < n; j++) {
        a[i][j] = (a[i][j] * a[k][k] - a[i][k] * a[k][j]) / prev;
      }
    }
    prev = a[k][k];
  }
  return sign * a[n - 1][n - 1];
}

export function matDeterminant(m: MatVal, loc: SourceLoc): QValue {
  if (m.rows !== m.cols) {
    throw new RuntimeError(`Determinant requires a square matrix, got ${m.rows}x${m.cols}.`, loc, "MathError");
  }
  const n = m.rows;
  const elemKind = commonNumericKind(m.data, loc);

  if (elemKind === "Int" || elemKind === "BigInt") {
    const a = Array.from({ length: n }, (_, r) =>
      Array.from({ length: n }, (_, c) => asBigInt(m.data[r * n + c] as NumericValue))
    );
    const det = bareissDet(a);
    if (elemKind === "BigInt") return V.bigint(det);
    if (det < BigInt(INT_MIN) || det > BigInt(INT_MAX)) {
      throw new RuntimeError(
        `Int overflow in matrix determinant (${det}); cast matrix to BigInt or Double.`,
        loc,
        "MathError"
      );
    }
    return V.int(Number(det));
  }

  if (elemKind === "Complex") {
    const a = Array.from({ length: n }, (_, r) =>
      Array.from({ length: n }, (_, c) => asComplex(m.data[r * n + c] as NumericValue))
    );
    let scale = 0;
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        const mag = Math.hypot(a[r][c].re, a[r][c].im);
        if (mag > scale) scale = mag;
      }
    }
    if (scale === 0) return V.complex(0, 0);

    let sign = 1;
    let detRe = 1;
    let detIm = 0;

    for (let col = 0; col < n; col++) {
      let pivot = col;
      let maxMag = Math.hypot(a[col][col].re, a[col][col].im);
      for (let r = col + 1; r < n; r++) {
        const mag = Math.hypot(a[r][col].re, a[r][col].im);
        if (mag > maxMag) {
          maxMag = mag;
          pivot = r;
        }
      }
      if (maxMag <= 1e-12 * scale) return V.complex(0, 0);
      if (pivot !== col) {
        [a[col], a[pivot]] = [a[pivot], a[col]];
        sign = -sign;
      }
      const p = a[col][col];
      const nextRe = detRe * p.re - detIm * p.im;
      const nextIm = detRe * p.im + detIm * p.re;
      detRe = nextRe;
      detIm = nextIm;
      const pDenom = p.re * p.re + p.im * p.im;

      for (let r = col + 1; r < n; r++) {
        const cur = a[r][col];
        const fRe = (cur.re * p.re + cur.im * p.im) / pDenom;
        const fIm = (cur.im * p.re - cur.re * p.im) / pDenom;
        for (let c = col; c < n; c++) {
          const v = a[col][c];
          a[r][c] = {
            re: a[r][c].re - (fRe * v.re - fIm * v.im),
            im: a[r][c].im - (fRe * v.im + fIm * v.re),
          };
        }
      }
    }
    return V.complex(sign * detRe, sign * detIm);
  }

  const a = Array.from({ length: n }, (_, r) =>
    Array.from({ length: n }, (_, c) => asNumber(m.data[r * n + c] as NumericValue))
  );

  let scale = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const v = Math.abs(a[r][c]);
      if (v > scale) scale = v;
    }
  }
  if (scale === 0) return coerceToKind(V.double(0), elemKind, loc);

  let det = 1;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(a[r][col]) > Math.abs(a[pivot][col])) pivot = r;
    }
    if (Math.abs(a[pivot][col]) < 1e-12 * scale) {
      return coerceToKind(V.double(0), elemKind, loc);
    }
    if (pivot !== col) {
      [a[col], a[pivot]] = [a[pivot], a[col]];
      det = -det;
    }
    det *= a[col][col];
    for (let r = col + 1; r < n; r++) {
      const factor = a[r][col] / a[col][col];
      for (let c = col; c < n; c++) {
        a[r][c] -= factor * a[col][c];
      }
    }
  }
  if (elemKind === "Float") return V.float(det);
  return V.double(det);
}

export function matInverse(m: MatVal, loc: SourceLoc): MatVal {
  if (m.rows !== m.cols) {
    throw new RuntimeError(`Matrix inverse requires a square matrix, got ${m.rows}x${m.cols}.`, loc, "MathError");
  }
  const n = m.rows;
  const isComplex = m.data.some((x) => x.kind === "Complex");

  if (isComplex) {
    const aug = Array.from({ length: n }, (_, r) => [
      ...Array.from({ length: n }, (_, c) => asComplex(m.data[r * n + c] as NumericValue)),
      ...Array.from({ length: n }, (_, c) => ({ re: r === c ? 1 : 0, im: 0 })),
    ]);

    let scale = 0;
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        const mag = Math.hypot(aug[r][c].re, aug[r][c].im);
        if (mag > scale) scale = mag;
      }
    }
    if (scale === 0) {
      throw new RuntimeError("Matrix is singular and cannot be inverted.", loc, "MathError");
    }

    for (let col = 0; col < n; col++) {
      let pivot = col;
      let maxMag = Math.hypot(aug[col][col].re, aug[col][col].im);
      for (let r = col + 1; r < n; r++) {
        const mag = Math.hypot(aug[r][col].re, aug[r][col].im);
        if (mag > maxMag) {
          maxMag = mag;
          pivot = r;
        }
      }
      if (maxMag < 1e-12 * scale) {
        throw new RuntimeError("Matrix is singular and cannot be inverted.", loc, "MathError");
      }
      if (pivot !== col) [aug[col], aug[pivot]] = [aug[pivot], aug[col]];

      const p = aug[col][col];
      const pDenom = p.re * p.re + p.im * p.im;
      for (let c = 0; c < 2 * n; c++) {
        const v = aug[col][c];
        aug[col][c] = {
          re: (v.re * p.re + v.im * p.im) / pDenom,
          im: (v.im * p.re - v.re * p.im) / pDenom,
        };
      }
      for (let r = 0; r < n; r++) {
        if (r === col) continue;
        const f = aug[r][col];
        for (let c = 0; c < 2 * n; c++) {
          const v = aug[col][c];
          aug[r][c] = {
            re: aug[r][c].re - (f.re * v.re - f.im * v.im),
            im: aug[r][c].im - (f.re * v.im + f.im * v.re),
          };
        }
      }
    }
    const data: QValue[] = [];
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        data.push(V.complex(aug[r][n + c].re, aug[r][n + c].im));
      }
    }
    return { kind: "Matrix", rows: n, cols: n, data };
  }

  const aug = Array.from({ length: n }, (_, r) => [
    ...Array.from({ length: n }, (_, c) => asNumber(m.data[r * n + c] as NumericValue)),
    ...Array.from({ length: n }, (_, c) => (r === c ? 1 : 0)),
  ]);

  let scale = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const v = Math.abs(aug[r][c]);
      if (v > scale) scale = v;
    }
  }
  if (scale === 0) {
    throw new RuntimeError("Matrix is singular and cannot be inverted.", loc, "MathError");
  }

  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(aug[r][col]) > Math.abs(aug[pivot][col])) pivot = r;
    }
    if (Math.abs(aug[pivot][col]) < 1e-12 * scale) {
      throw new RuntimeError("Matrix is singular and cannot be inverted.", loc, "MathError");
    }
    if (pivot !== col) [aug[col], aug[pivot]] = [aug[pivot], aug[col]];

    const diag = aug[col][col];
    for (let c = 0; c < 2 * n; c++) aug[col][c] /= diag;

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = aug[r][col];
      for (let c = 0; c < 2 * n; c++) aug[r][c] -= factor * aug[col][c];
    }
  }

  const data: QValue[] = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      data.push(V.double(aug[r][n + c]));
    }
  }
  return { kind: "Matrix", rows: n, cols: n, data };
}

export function matPower(m: MatVal, exp: number, loc: SourceLoc): MatVal {
  if (m.rows !== m.cols) {
    throw new RuntimeError(
      `Matrix exponentiation requires a square matrix, got ${m.rows}x${m.cols}.`,
      loc, "MathError"
    );
  }
  const n = m.rows;
  const targetKind: NumericValue["kind"] =
    commonNumericKind(m.data, loc) === "Complex" ? "Complex" : "Double";

  const makeId = (): MatVal => {
    const data: QValue[] = new Array(n * n);
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        data[r * n + c] = coerceToKind(V.int(r === c ? 1 : 0), targetKind, loc);
      }
    }
    return { kind: "Matrix", rows: n, cols: n, data };
  };

  if (exp === 0) return makeId();
  let base: MatVal =
    exp < 0
      ? matInverse(m, loc)
      : {
        kind: "Matrix",
        rows: n,
        cols: n,
        data: m.data.map((el) => coerceToKind(el, targetKind, loc)),
      };
  let power = Math.abs(exp);
  let acc: MatVal = makeId();

  while (power > 0) {
    if ((power & 1) === 1) acc = matMul(acc, base, loc);
    power >>= 1;
    if (power > 0) base = matMul(base, base, loc);
  }
  return acc;
}

export function execBinary(op: OpCode, a: QValue, b: QValue, loc: SourceLoc): QValue {
  if (op === OpCode.ADD && (a.kind === "String" || b.kind === "String")) {
    return V.str(valueToString(a) + valueToString(b));
  }

  // Scalar + Scalar
  if (isNumVal(a) && isNumVal(b)) {
    return execBinaryScalar(op, a, b, loc);
  }

  // Vector +/- Vector
  if ((op === OpCode.ADD || op === OpCode.SUB) && a.kind === "Vector" && b.kind === "Vector") {
    if (a.data.length !== b.data.length) {
      throw new RuntimeError(`Vector dimension mismatch: ${a.data.length} vs ${b.data.length}.`, loc, "MathError");
    }
    return {
      kind: "Vector",
      elemKind: promotedKindName(vecElemKind(a), vecElemKind(b)),
      data: a.data.map((x, i) => execBinaryScalar(op, x as NumericValue, b.data[i] as NumericValue, loc)),
    };
  }

  // Matrix +/- Matrix
  if ((op === OpCode.ADD || op === OpCode.SUB) && a.kind === "Matrix" && b.kind === "Matrix") {
    if (a.rows !== b.rows || a.cols !== b.cols) {
      throw new RuntimeError(
        `Matrix dimension mismatch: (${a.rows}x${a.cols}) vs(${b.rows}x${b.cols}).`,
        loc, "MathError"
      );
    }
    return {
      kind: "Matrix",
      rows: a.rows,
      cols: a.cols,
      data: a.data.map((x, i) => execBinaryScalar(op, x as NumericValue, b.data[i] as NumericValue, loc)),
    };
  }

  // Multiplication variants
  if (op === OpCode.MUL) {
    if (isNumVal(a) && b.kind === "Vector") {
      return {
        kind: "Vector",
        elemKind: promotedKindName(a.kind, vecElemKind(b)),
        data: b.data.map((x) => execBinaryScalar(OpCode.MUL, a, x as NumericValue, loc)),
      };
    }
    if (a.kind === "Vector" && isNumVal(b)) {
      return {
        kind: "Vector",
        elemKind: promotedKindName(vecElemKind(a), b.kind),
        data: a.data.map((x) => execBinaryScalar(OpCode.MUL, x as NumericValue, b, loc)),
      };
    }
    if (isNumVal(a) && b.kind === "Matrix") {
      return {
        kind: "Matrix",
        rows: b.rows,
        cols: b.cols,
        data: b.data.map((x) => execBinaryScalar(OpCode.MUL, a, x as NumericValue, loc)),
      };
    }
    if (a.kind === "Matrix" && isNumVal(b)) {
      return {
        kind: "Matrix",
        rows: a.rows,
        cols: a.cols,
        data: a.data.map((x) => execBinaryScalar(OpCode.MUL, x as NumericValue, b, loc)),
      };
    }
    if (a.kind === "Vector" && b.kind === "Vector") {
      return dotProduct(a, b, loc);
    }
    if (a.kind === "Matrix" && b.kind === "Vector") {
      if (a.cols !== b.data.length) {
        throw new RuntimeError(`Matrix * Vector dimension mismatch: (${a.rows}x${a.cols}) * (${b.data.length}).`, loc, "MathError");
      }
      const data: QValue[] = new Array(a.rows);
      for (let r = 0; r < a.rows; r++) {
        let acc = execBinaryScalar(OpCode.MUL, a.data[r * a.cols] as NumericValue, b.data[0] as NumericValue, loc);
        for (let c = 1; c < a.cols; c++) {
          const prod = execBinaryScalar(OpCode.MUL, a.data[r * a.cols + c] as NumericValue, b.data[c] as NumericValue, loc);
          acc = execBinaryScalar(OpCode.ADD, acc, prod, loc);
        }
        data[r] = acc;
      }
      return { kind: "Vector", data };
    }
    if (a.kind === "Vector" && b.kind === "Matrix") {
      if (a.data.length !== b.rows) {
        throw new RuntimeError(`Vector * Matrix dimension mismatch: (${a.data.length}) * (${b.rows}x${b.cols}).`, loc, "MathError");
      }
      const data: QValue[] = new Array(b.cols);
      for (let c = 0; c < b.cols; c++) {
        let acc = execBinaryScalar(OpCode.MUL, a.data[0] as NumericValue, b.data[c] as NumericValue, loc);
        for (let r = 1; r < b.rows; r++) {
          const prod = execBinaryScalar(OpCode.MUL, a.data[r] as NumericValue, b.data[r * b.cols + c] as NumericValue, loc);
          acc = execBinaryScalar(OpCode.ADD, acc, prod, loc);
        }
        data[c] = acc;
      }
      return { kind: "Vector", data };
    }
    if (a.kind === "Matrix" && b.kind === "Matrix") {
      return matMul(a, b, loc);
    }
  }

  // Division by scalar
  if (op === OpCode.DIV && isNumVal(b)) {
    if (a.kind === "Vector") {
      const raw = promotedKindName(vecElemKind(a), b.kind);
      const elemKind: NumericValue["kind"] =
        raw === "Int" || raw === "BigInt" ? "Double" : raw;
      return {
        kind: "Vector",
        elemKind,
        data: a.data.map((x) => execBinaryScalar(OpCode.DIV, x as NumericValue, b, loc)),
      };
    }
    if (a.kind === "Matrix") {
      return {
        kind: "Matrix",
        rows: a.rows,
        cols: a.cols,
        data: a.data.map((x) => execBinaryScalar(OpCode.DIV, x as NumericValue, b, loc)),
      };
    }
  }

  // Matrix ** Int
  if (op === OpCode.POW && a.kind === "Matrix") {
    return matPower(a, asIndex(b, loc), loc);
  }

  // Vector cross Vector
  if (op === OpCode.CROSS && a.kind === "Vector" && b.kind === "Vector") {
    return crossProduct(a, b, loc);
  }

  // Set algebra
  if (a.kind === "Set" && b.kind === "Set") {
    if (op === OpCode.UNION) {
      const elements = new Map<string, QValue>();
      for (const [k, v] of a.elements) elements.set(k, cloneValue(v));
      for (const [k, v] of b.elements) elements.set(k, cloneValue(v));
      return { kind: "Set", elements };
    }
    if (op === OpCode.INTER) {
      const elements = new Map<string, QValue>();
      for (const [k, v] of a.elements) {
        if (b.elements.has(k)) elements.set(k, cloneValue(v));
      }
      return { kind: "Set", elements };
    }
    if (op === OpCode.SET_DIFF) {
      const elements = new Map<string, QValue>();
      for (const [k, v] of a.elements) {
        if (!b.elements.has(k)) elements.set(k, cloneValue(v));
      }
      return { kind: "Set", elements };
    }
  }

  throw new RuntimeError(`Operator '${OpCode[op]}' not supported for '${a.kind}' and '${b.kind}'.`, loc);
}

function approxScalarEqual(a: NumericValue, b: NumericValue, eps = APPROX_EPSILON): boolean {
  if (a.kind === "BigInt" && b.kind === "BigInt") {
    const diff = a.value >= b.value ? a.value - b.value : b.value - a.value;
    return Number(diff) <= eps;
  }
  const ca = asComplex(a);
  const cb = asComplex(b);
  const dist = Math.hypot(ca.re - cb.re, ca.im - cb.im);
  if (eps === 0) return dist === 0;
  const scale = Math.max(Math.hypot(ca.re, ca.im), Math.hypot(cb.re, cb.im), 1);
  const ulpSlack = 2 * Number.EPSILON * scale;
  return dist <= eps + (eps >= ulpSlack ? ulpSlack : 0);
}

export function execApproxEqual(a: QValue, b: QValue, tol: number, loc: SourceLoc): boolean {
  if (Number.isNaN(tol) || tol < 0) {
    throw new RuntimeError(`Tolerance for '~=' must be non-negative, got ${tol}.`, loc, "MathError");
  }
  if (isNumVal(a) && isNumVal(b)) return approxScalarEqual(a, b, tol);
  if (a.kind === "Vector" && b.kind === "Vector") {
    return (
      a.data.length === b.data.length &&
      a.data.every((x, i) => approxScalarEqual(x as NumericValue, b.data[i] as NumericValue, tol))
    );
  }
  if (a.kind === "Matrix" && b.kind === "Matrix") {
    return (
      a.rows === b.rows &&
      a.cols === b.cols &&
      a.data.every((x, i) => approxScalarEqual(x as NumericValue, b.data[i] as NumericValue, tol))
    );
  }
  throw new RuntimeError(`Cannot apply '~=' to '${a.kind}' and '${b.kind}'.`, loc, "MathError");
}

export function execCompare(op: OpCode, a: QValue, b: QValue, loc: SourceLoc): boolean {
  if (op === OpCode.APPROX_EQ) {
    return execApproxEqual(a, b, APPROX_EPSILON, loc);
  }

  if (op === OpCode.EQ) return valuesEqual(a, b);
  if (op === OpCode.NEQ) return !valuesEqual(a, b);

  if (op === OpCode.IN) {
    switch (b.kind) {
      case "List":
      case "Heap":
        return b.elements.some((el) => valuesEqual(el, a));
      case "Deque": {
        for (let i = 0; i < b.deque.size; i++) {
          if (valuesEqual(dequeAt(b.deque, i), a)) return true;
        }
        return false;
      }
      case "Set":
        return b.elements.has(valueKey(a));
      case "Map":
        return b.entries.has(valueKey(a));
      case "String":
        return a.kind === "String" && b.value.includes(a.value);
      default:
        throw new RuntimeError(`Operator 'in' not supported for '${b.kind}'.`, loc);
    }
  }

  const cmp = compareOrdered(a, b, loc);
  switch (op) {
    case OpCode.LT: return cmp < 0;
    case OpCode.LE: return cmp <= 0;
    case OpCode.GT: return cmp > 0;
    case OpCode.GE: return cmp >= 0;
    default:
      throw new RuntimeError(`Unhandled comparison '${OpCode[op]}'.`, loc);
  }
}
