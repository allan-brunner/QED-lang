import { SourceLoc } from "./bytecode.js";
import { NumericValue, RuntimeError, asIndex, asNumber, isNumVal } from "./ops.js";
import { NativeFn, QValue, V } from "./value.js";
import { solveNonlinearLM } from "./solver.js";

type InvokeFn = (callee: QValue, args: readonly QValue[], loc: SourceLoc) => QValue;

interface DerivMeta {
  readonly base: QValue;
  readonly order: number;
}

const EPS = Number.EPSILON;
const derivMeta = new WeakMap<QValue, DerivMeta>();

const native = (name: string, fn: NativeFn): QValue => ({
  kind: "NativeFunc",
  name,
  fn,
});

function numArg(v: QValue | undefined, loc: SourceLoc): number {
  if (!v || !isNumVal(v)) {
    throw new RuntimeError("Expected numeric argument.", loc, "ValueError");
  }
  return asNumber(v);
}

function vecArg(v: QValue | undefined, loc: SourceLoc): number[] {
  if (!v || v.kind !== "Vector") {
    throw new RuntimeError("Expected Vector argument.", loc, "ValueError");
  }
  return v.data.map((el) => {
    if (!isNumVal(el)) throw new RuntimeError("Expected real Vector element.", loc, "ValueError");
    return asNumber(el);
  });
}

function toVecVal(coords: readonly number[]): QValue {
  return { kind: "Vector", data: coords.map((n) => V.double(n)), elemKind: "Double" };
}

function makeScalarEval(
  invoke: InvokeFn | undefined,
  fnVal: QValue,
  loc: SourceLoc
): (x: number) => number {
  if (!invoke) {
    throw new RuntimeError("VM callback invocation unavailable.", loc, "Fatal");
  }
  return (x: number): number => {
    const res = invoke(fnVal, [V.double(x)], loc);
    if (!isNumVal(res)) {
      throw new RuntimeError(`Expected numeric return value, got '${res.kind}'.`, loc, "ValueError");
    }
    const val = asNumber(res);
    if (!Number.isFinite(val)) {
      throw new RuntimeError(`Function evaluated to non-finite value (${val}) at x = ${x}.`, loc, "MathError");
    }
    return val;
  };
}

function makeVecScalarEval(
  invoke: InvokeFn | undefined,
  fnVal: QValue,
  loc: SourceLoc
): (coords: readonly number[]) => number {
  if (!invoke) {
    throw new RuntimeError("VM callback invocation unavailable.", loc, "Fatal");
  }
  return (coords: readonly number[]): number => {
    const res = invoke(fnVal, [toVecVal(coords)], loc);
    if (!isNumVal(res)) {
      throw new RuntimeError(`Expected numeric return value, got '${res.kind}'.`, loc, "ValueError");
    }
    return asNumber(res);
  };
}

function makeVecFieldEval(
  invoke: InvokeFn | undefined,
  fnVal: QValue,
  loc: SourceLoc
): (coords: readonly number[]) => number[] {
  if (!invoke) {
    throw new RuntimeError("VM callback invocation unavailable.", loc, "Fatal");
  }
  return (coords: readonly number[]): number[] => {
    const res = invoke(fnVal, [toVecVal(coords)], loc);
    if (res.kind !== "Vector") {
      throw new RuntimeError(`Expected Vector return value, got '${res.kind}'.`, loc, "ValueError");
    }
    return res.data.map((el) => asNumber(el as NumericValue));
  };
}

/**
 * High-accuracy central finite-difference stencils (O(h^4) for orders 1..4).
 */
function evalNthDerivative(f: (x: number) => number, x: number, order: number): number {
  if (order === 0) return f(x);
  const scale = Math.max(Math.abs(x), 1.0);

  if (order === 1) {
    const h = scale * Math.pow(EPS, 1 / 5);
    return (-f(x + 2 * h) + 8 * f(x + h) - 8 * f(x - h) + f(x - 2 * h)) / (12 * h);
  }
  if (order === 2) {
    const h = scale * Math.pow(EPS, 1 / 6);
    return (
      (-f(x + 2 * h) + 16 * f(x + h) - 30 * f(x) + 16 * f(x - h) - f(x - 2 * h)) /
      (12 * h * h)
    );
  }
  if (order === 3) {
    const h = scale * Math.pow(EPS, 1 / 7);
    return (
      (-f(x + 3 * h) +
        8 * f(x + 2 * h) -
        13 * f(x + h) +
        13 * f(x - h) -
        8 * f(x - 2 * h) +
        f(x - 3 * h)) /
      (8 * h * h * h)
    );
  }
  if (order === 4) {
    const h = scale * Math.pow(EPS, 1 / 8);
    const h4 = h * h * h * h;
    return (
      (-f(x + 3 * h) +
        12 * f(x + 2 * h) -
        39 * f(x + h) +
        56 * f(x) -
        39 * f(x - h) +
        12 * f(x - 2 * h) -
        f(x - 3 * h)) /
      (6 * h4)
    );
  }

  const h = scale * Math.pow(EPS, 1 / (order + 2));
  return (
    (evalNthDerivative(f, x + h, order - 1) - evalNthDerivative(f, x - h, order - 1)) /
    (2 * h)
  );
}

function makeDerivativeFunc(
  fnVal: QValue,
  addOrder: number,
  invoke: InvokeFn | undefined
): QValue {
  const existing = derivMeta.get(fnVal);
  const base = existing ? existing.base : fnVal;
  const order = (existing ? existing.order : 0) + addOrder;

  if (order === 0) return base;

  const derived = native(`deriv^${order}`, (args, callLoc) => {
    const x = numArg(args[0], callLoc);
    const f = makeScalarEval(invoke, base, callLoc);
    return V.double(evalNthDerivative(f, x, order));
  });

  derivMeta.set(derived, { base, order });
  return derived;
}

function adaptiveSimpson(
  f: (x: number) => number,
  a: number,
  b: number,
  tol = 1e-10,
  maxDepth = 16
): number {
  if (a === b) return 0;
  let sign = 1;
  if (a > b) {
    const tmp = a;
    a = b;
    b = tmp;
    sign = -1;
  }

  const simpson = (x0: number, x2: number, f0: number, fm: number, f2: number): number =>
    ((x2 - x0) * (f0 + 4 * fm + f2)) / 6;

  const recurse = (
    x0: number,
    x2: number,
    f0: number,
    fm: number,
    f2: number,
    whole: number,
    eps: number,
    depth: number
  ): number => {
    const xm = 0.5 * (x0 + x2);
    const xl = 0.5 * (x0 + xm);
    const xr = 0.5 * (xm + x2);
    const fl = f(xl);
    const fr = f(xr);
    const left = simpson(x0, xm, f0, fl, fm);
    const right = simpson(xm, x2, fm, fr, f2);
    const delta = left + right - whole;

    if (depth <= 0 || (depth <= maxDepth - 2 && Math.abs(delta) <= 15 * eps)) {
      return left + right + delta / 15;
    }
    return (
      recurse(x0, xm, f0, fl, fm, left, eps / 2, depth - 1) +
      recurse(xm, x2, fm, fr, f2, right, eps / 2, depth - 1)
    );
  };

  const fa = f(a);
  const fb = f(b);
  const fm = f(0.5 * (a + b));
  const whole = simpson(a, b, fa, fm, fb);
  return sign * recurse(a, b, fa, fm, fb, whole, tol, maxDepth);
}

function brentRoot(
  f: (x: number) => number,
  a0: number,
  b0: number,
  loc: SourceLoc,
  tol = 1e-12,
  maxIter = 100
): number {
  let a = a0;
  let b = b0;
  let fa = f(a);
  let fb = f(b);

  if (fa === 0) return a;
  if (fb === 0) return b;
  if ((fa > 0 && fb > 0) || (fa < 0 && fb < 0)) {
    throw new RuntimeError(
      `findZero requires a sign change on [${a0}, ${b0}], got f(${a0}) = ${fa} and f(${b0}) = ${fb}.`,
      loc,
      "MathError"
    );
  }

  let c = a;
  let fc = fa;
  let d = b - a;
  let e = d;

  for (let iter = 0; iter < maxIter; iter++) {
    if ((fb > 0 && fc > 0) || (fb < 0 && fc < 0)) {
      c = a;
      fc = fa;
      d = b - a;
      e = d;
    }
    if (Math.abs(fc) < Math.abs(fb)) {
      a = b;
      b = c;
      c = a;
      fa = fb;
      fb = fc;
      fc = fa;
    }

    const tol1 = 2 * EPS * Math.abs(b) + 0.5 * tol;
    const xm = 0.5 * (c - b);
    if (Math.abs(xm) <= tol1 || fb === 0) return b;

    if (Math.abs(e) >= tol1 && Math.abs(fa) > Math.abs(fb)) {
      const s = fb / fa;
      let p: number;
      let q: number;
      if (a === c) {
        p = 2 * xm * s;
        q = 1 - s;
      } else {
        const q1 = fa / fc;
        const r = fb / fc;
        p = s * (2 * xm * q1 * (q1 - r) - (b - a) * (r - 1));
        q = (q1 - 1) * (r - 1) * (s - 1);
      }
      if (p > 0) q = -q;
      p = Math.abs(p);
      if (2 * p < Math.min(3 * xm * q - Math.abs(tol1 * q), Math.abs(e * q))) {
        e = d;
        d = p / q;
      } else {
        d = xm;
        e = d;
      }
    } else {
      d = xm;
      e = d;
    }

    a = b;
    fa = fb;
    b += Math.abs(d) > tol1 ? d : xm >= 0 ? tol1 : -tol1;
    fb = f(b);
  }

  throw new RuntimeError(
    `findZero did not converge on [${a0}, ${b0}] within ${maxIter} iterations.`,
    loc,
    "MathError"
  );
}

function newtonRoot(
  f: (x: number) => number,
  x0: number,
  loc: SourceLoc,
  tol = 1e-12,
  maxIter = 100
): number {
  let x = x0;
  for (let iter = 0; iter < maxIter; iter++) {
    const fx = f(x);
    if (Math.abs(fx) <= tol) return x;
    const dfx = evalNthDerivative(f, x, 1);
    if (Math.abs(dfx) < 1e-15) {
      throw new RuntimeError(
        `newton encountered a zero derivative at x = ${x}.`,
        loc,
        "MathError"
      );
    }
    const next = x - fx / dfx;
    if (Math.abs(next - x) <= tol * (1 + Math.abs(next))) return next;
    x = next;
  }
  throw new RuntimeError(
    `newton did not converge from x0 = ${x0} within ${maxIter} iterations.`,
    loc,
    "MathError"
  );
}

export function loadAnalysisModule(
  globals: Map<string, QValue>,
  invoke?: InvokeFn
): void {
  globals.set(
    "deriv",
    native("deriv", (args) => makeDerivativeFunc(args[0], 1, invoke))
  );

  globals.set(
    "nthDeriv",
    native("nthDeriv", (args, callLoc) => {
      const n = asIndex(args[1], callLoc);
      if (n < 0) {
        throw new RuntimeError(
          `Derivative order must be non-negative, got ${n}.`,
          callLoc,
          "MathError"
        );
      }
      return makeDerivativeFunc(args[0], n, invoke);
    })
  );

  globals.set(
    "diff",
    native("diff", (args, callLoc) => {
      const x = numArg(args[1], callLoc);
      const existing = derivMeta.get(args[0]);
      const base = existing ? existing.base : args[0];
      const order = (existing ? existing.order : 0) + 1;
      const f = makeScalarEval(invoke, base, callLoc);
      return V.double(evalNthDerivative(f, x, order));
    })
  );

  globals.set(
    "integrate",
    native("integrate", (args, callLoc) => {
      const f = makeScalarEval(invoke, args[0], callLoc);
      const a = numArg(args[1], callLoc);
      const b = numArg(args[2], callLoc);
      return V.double(adaptiveSimpson(f, a, b));
    })
  );

  globals.set(
    "findZero",
    native("findZero", (args, callLoc) => {
      const f = makeScalarEval(invoke, args[0], callLoc);
      const a = numArg(args[1], callLoc);
      const b = numArg(args[2], callLoc);
      return V.double(brentRoot(f, a, b, callLoc));
    })
  );

  globals.set(
    "newton",
    native("newton", (args, callLoc) => {
      const f = makeScalarEval(invoke, args[0], callLoc);
      const x0 = numArg(args[1], callLoc);
      return V.double(newtonRoot(f, x0, callLoc));
    })
  );

  globals.set(
    "grad",
    native("grad", (args, callLoc) => {
      const f = makeVecScalarEval(invoke, args[0], callLoc);
      const pt = vecArg(args[1], callLoc);
      const n = pt.length;
      const out: QValue[] = new Array(n);

      for (let i = 0; i < n; i++) {
        const orig = pt[i];
        const f1d = (xi: number): number => {
          pt[i] = xi;
          return f(pt);
        };
        out[i] = V.double(evalNthDerivative(f1d, orig, 1));
        pt[i] = orig;
      }

      return { kind: "Vector", data: out, elemKind: "Double" };
    })
  );

  globals.set(
    "jacobian",
    native("jacobian", (args, callLoc) => {
      const f = makeVecFieldEval(invoke, args[0], callLoc);
      const pt = vecArg(args[1], callLoc);
      const cols = pt.length;
      if (cols === 0) {
        throw new RuntimeError("jacobian requires a non-empty input vector.", callLoc, "MathError");
      }

      const f0 = f(pt);
      const rows = f0.length;
      if (rows === 0) {
        throw new RuntimeError("jacobian requires a non-empty output vector.", callLoc, "MathError");
      }

      const data: QValue[] = new Array(rows * cols);
      for (let j = 0; j < cols; j++) {
        const orig = pt[j];
        const h = Math.max(Math.abs(orig), 1.0) * Math.pow(EPS, 1 / 5);

        pt[j] = orig + 2 * h;
        const fp2 = f(pt);
        pt[j] = orig + h;
        const fp1 = f(pt);
        pt[j] = orig - h;
        const fm1 = f(pt);
        pt[j] = orig - 2 * h;
        const fm2 = f(pt);
        pt[j] = orig;

        for (let i = 0; i < rows; i++) {
          data[i * cols + j] = V.double((-fp2[i] + 8 * fp1[i] - 8 * fm1[i] + fm2[i]) / (12 * h));
        }
      }

      return { kind: "Matrix", rows, cols, data };
    })
  );

  globals.set(
    "hessian",
    native("hessian", (args, callLoc) => {
      const f = makeVecScalarEval(invoke, args[0], callLoc);
      const pt = vecArg(args[1], callLoc);
      const n = pt.length;
      if (n === 0) {
        throw new RuntimeError("hessian requires a non-empty input vector.", callLoc, "MathError");
      }

      const data: QValue[] = new Array(n * n);
      const steps = pt.map((x) => Math.max(Math.abs(x), 1.0) * Math.pow(EPS, 1 / 4));

      for (let i = 0; i < n; i++) {
        const origI = pt[i];
        const f1d = (xi: number): number => {
          pt[i] = xi;
          return f(pt);
        };
        data[i * n + i] = V.double(evalNthDerivative(f1d, origI, 2));
        pt[i] = origI;

        for (let j = i + 1; j < n; j++) {
          const origJ = pt[j];
          const hi = steps[i];
          const hj = steps[j];

          pt[i] = origI + hi; pt[j] = origJ + hj; const fpp = f(pt);
          pt[i] = origI + hi; pt[j] = origJ - hj; const fpm = f(pt);
          pt[i] = origI - hi; pt[j] = origJ + hj; const fmp = f(pt);
          pt[i] = origI - hi; pt[j] = origJ - hj; const fmm = f(pt);

          pt[i] = origI;
          pt[j] = origJ;

          const mixed = V.double((fpp - fpm - fmp + fmm) / (4 * hi * hj));
          data[i * n + j] = mixed;
          data[j * n + i] = mixed;
        }
      }

      return { kind: "Matrix", rows: n, cols: n, data };
    })
  );

  const makeSystemSolver = (mode: "root" | "leastSquares") =>
    native(mode === "root" ? "solveSystem" : "leastSquares", (args, callLoc) => {
      const f = makeVecFieldEval(invoke, args[0], callLoc);
      const hasTarget = args.length === 3;
      const target = hasTarget ? vecArg(args[1], callLoc) : undefined;
      const x0 = vecArg(hasTarget ? args[2] : args[1], callLoc);

      const evalResidual = (coords: readonly number[]): number[] => {
        const y = f(coords);
        if (!target) return y;
        if (y.length !== target.length) {
          throw new RuntimeError(
            `Target vector length (${target.length}) does not match function output length (${y.length}).`,
            callLoc,
            "MathError"
          );
        }
        return y.map((yi, i) => yi - target[i]);
      };

      const sol = solveNonlinearLM(evalResidual, x0, { mode }, callLoc);
      return toVecVal(sol);
    });

  globals.set("solveSystem", makeSystemSolver("root"));
  globals.set("leastSquares", makeSystemSolver("leastSquares"));
}
