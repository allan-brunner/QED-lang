import { SourceLoc } from "./bytecode.js";
import { RuntimeError } from "./ops.js";

const EPS = Number.EPSILON;

interface HouseholderReflector {
  readonly k: number;
  readonly v: number[];
  readonly beta: number;
}

interface QRFactorization {
  readonly R: number[][];
  readonly reflectors: HouseholderReflector[];
  readonly m: number;
  readonly n: number;
}

function norm2(v: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  return Math.sqrt(sum);
}

function maxAbs(v: readonly number[]): number {
  let m = 0;
  for (let i = 0; i < v.length; i++) {
    const a = Math.abs(v[i]);
    if (a > m) m = a;
  }
  return m;
}

/**
 * Square linear solve A * x = b via Gaussian elimination with partial pivoting.
 * Returns null if A is singular.
 */
export function solveLU(
  A: readonly (readonly number[])[],
  b: readonly number[]
): number[] | null {
  const n = A.length;
  const M = A.map((row) => [...row]);
  const rhs = [...b];

  let scale = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const a = Math.abs(M[r][c]);
      if (a > scale) scale = a;
    }
  }
  if (scale === 0) return null;

  for (let col = 0; col < n; col++) {
    let pivot = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxVal) {
        maxVal = v;
        pivot = r;
      }
    }
    if (maxVal <= 1e-14 * scale) return null;

    if (pivot !== col) {
      [M[col], M[pivot]] = [M[pivot], M[col]];
      [rhs[col], rhs[pivot]] = [rhs[pivot], rhs[col]];
    }

    const diag = M[col][col];
    for (let r = col + 1; r < n; r++) {
      const factor = M[r][col] / diag;
      if (factor === 0) continue;
      for (let c = col + 1; c < n; c++) {
        M[r][c] -= factor * M[col][c];
      }
      rhs[r] -= factor * rhs[col];
    }
  }

  const x = new Array<number>(n);
  for (let r = n - 1; r >= 0; r--) {
    let sum = rhs[r];
    for (let c = r + 1; c < n; c++) sum -= M[r][c] * x[c];
    x[r] = sum / M[r][r];
  }
  return x;
}

/**
 * Householder QR factorization for m >= n.
 */
function qrFactor(
  A: readonly (readonly number[])[],
  m: number,
  n: number
): QRFactorization {
  const R = A.map((row) => [...row]);
  const reflectors: HouseholderReflector[] = [];

  for (let k = 0; k < n; k++) {
    let colNormSq = 0;
    for (let i = k; i < m; i++) colNormSq += R[i][k] * R[i][k];
    const colNorm = Math.sqrt(colNormSq);
    if (colNorm === 0) continue;

    const alpha = R[k][k] >= 0 ? -colNorm : colNorm;
    const v = new Array<number>(m - k);
    v[0] = R[k][k] - alpha;
    for (let i = 1; i < v.length; i++) v[i] = R[k + i][k];

    let vNormSq = 0;
    for (let i = 0; i < v.length; i++) vNormSq += v[i] * v[i];
    if (vNormSq === 0) continue;
    const beta = 2 / vNormSq;

    reflectors.push({ k, v, beta });

    R[k][k] = alpha;
    for (let i = k + 1; i < m; i++) R[i][k] = 0;

    for (let j = k + 1; j < n; j++) {
      let dot = 0;
      for (let i = 0; i < v.length; i++) dot += v[i] * R[k + i][j];
      const s = beta * dot;
      for (let i = 0; i < v.length; i++) R[k + i][j] -= s * v[i];
    }
  }

  return { R, reflectors, m, n };
}

function applyQTranspose(qr: QRFactorization, vec: number[]): void {
  for (const { k, v, beta } of qr.reflectors) {
    let dot = 0;
    for (let i = 0; i < v.length; i++) dot += v[i] * vec[k + i];
    const s = beta * dot;
    for (let i = 0; i < v.length; i++) vec[k + i] -= s * v[i];
  }
}

function applyQ(qr: QRFactorization, vec: number[]): void {
  for (let idx = qr.reflectors.length - 1; idx >= 0; idx--) {
    const { k, v, beta } = qr.reflectors[idx];
    let dot = 0;
    for (let i = 0; i < v.length; i++) dot += v[i] * vec[k + i];
    const s = beta * dot;
    for (let i = 0; i < v.length; i++) vec[k + i] -= s * v[i];
  }
}

function hasFullDiagRank(R: readonly (readonly number[])[], k: number): boolean {
  let maxDiag = 0;
  let minDiag = Infinity;
  for (let i = 0; i < k; i++) {
    const d = Math.abs(R[i][i]);
    if (d > maxDiag) maxDiag = d;
    if (d < minDiag) minDiag = d;
  }
  return maxDiag > 0 && minDiag > 1e-12 * maxDiag;
}

/**
 * Solves A * x = b for any real m x n matrix:
 * - m == n: exact solution via LU with partial pivoting
 * - m >  n: least-squares solution min ||A*x - b||_2 via Householder QR
 * - m <  n: minimum-norm solution A*x = b via Householder QR of A^T
 */
export function solveLinearReal(
  A: readonly (readonly number[])[],
  b: readonly number[],
  loc: SourceLoc
): number[] {
  const m = A.length;
  const n = m > 0 ? A[0].length : 0;
  if (m === 0 || n === 0) {
    throw new RuntimeError("Linear system matrix must be non-empty.", loc, "MathError");
  }
  if (b.length !== m) {
    throw new RuntimeError(
      `Linear system dimension mismatch: matrix has ${m} rows but right-hand vector has length ${b.length}.`,
      loc,
      "MathError"
    );
  }

  if (m === n) {
    const x = solveLU(A, b);
    if (!x) {
      throw new RuntimeError("Matrix is singular and linear system cannot be solved.", loc, "MathError");
    }
    return x;
  }

  if (m > n) {
    const qr = qrFactor(A, m, n);
    if (!hasFullDiagRank(qr.R, n)) {
      throw new RuntimeError("Overdetermined matrix is rank-deficient.", loc, "MathError");
    }
    const qtb = [...b];
    applyQTranspose(qr, qtb);
    const x = new Array<number>(n);
    for (let i = n - 1; i >= 0; i--) {
      let sum = qtb[i];
      for (let j = i + 1; j < n; j++) sum -= qr.R[i][j] * x[j];
      x[i] = sum / qr.R[i][i];
    }
    return x;
  }

  // m < n: factor A^T (n x m) = Q * R, solve R^T * y = b, return x = Q * [y; 0]
  const AT: number[][] = Array.from({ length: n }, (_, r) =>
    Array.from({ length: m }, (_, c) => A[c][r])
  );
  const qr = qrFactor(AT, n, m);
  if (!hasFullDiagRank(qr.R, m)) {
    throw new RuntimeError("Underdetermined matrix is rank-deficient.", loc, "MathError");
  }
  const y = new Array<number>(m);
  for (let i = 0; i < m; i++) {
    let sum = b[i];
    for (let j = 0; j < i; j++) sum -= qr.R[j][i] * y[j];
    y[i] = sum / qr.R[i][i];
  }
  const w = new Array<number>(n).fill(0);
  for (let i = 0; i < m; i++) w[i] = y[i];
  applyQ(qr, w);
  return w;
}

/**
 * Solves min || [J; sqrt(lambda)*D] * dx + [r; 0] ||_2^2 via Householder QR.
 * Works uniformly for m == n, m > n, and m < n.
 */
function solveDampedStepQR(
  J: readonly (readonly number[])[],
  r: readonly number[],
  lambda: number,
  diag: readonly number[]
): number[] | null {
  const m = J.length;
  const n = J[0].length;
  const mu = Math.sqrt(lambda);

  const aug: number[][] = new Array(m + n);
  for (let i = 0; i < m; i++) aug[i] = [...J[i]];
  for (let j = 0; j < n; j++) {
    const row = new Array<number>(n).fill(0);
    row[j] = mu * diag[j];
    aug[m + j] = row;
  }

  const rhs = new Array<number>(m + n).fill(0);
  for (let i = 0; i < m; i++) rhs[i] = -r[i];

  const qr = qrFactor(aug, m + n, n);
  applyQTranspose(qr, rhs);

  const dx = new Array<number>(n);
  for (let i = n - 1; i >= 0; i--) {
    const pivot = qr.R[i][i];
    if (Math.abs(pivot) < 1e-15 || !Number.isFinite(pivot)) return null;
    let sum = rhs[i];
    for (let j = i + 1; j < n; j++) sum -= qr.R[i][j] * dx[j];
    dx[i] = sum / pivot;
  }
  return dx;
}

function approxJacobianCentral(
  evalF: (x: readonly number[]) => number[],
  x: readonly number[],
  m: number
): number[][] {
  const n = x.length;
  const J: number[][] = Array.from({ length: m }, () => new Array<number>(n));
  const pt = [...x];

  for (let j = 0; j < n; j++) {
    const orig = pt[j];
    const h = Math.max(Math.abs(orig), 1.0) * Math.pow(EPS, 1 / 3);
    pt[j] = orig + h;
    const fp = evalF(pt);
    pt[j] = orig - h;
    const fm = evalF(pt);
    pt[j] = orig;

    if (fp.length !== m || fm.length !== m) {
      throw new Error(`Inconsistent output vector dimension in system function.`);
    }
    const inv2h = 1 / (2 * h);
    for (let i = 0; i < m; i++) {
      J[i][j] = (fp[i] - fm[i]) * inv2h;
    }
  }
  return J;
}

function computeGradAndScale(
  J: readonly (readonly number[])[],
  r: readonly number[]
): { grad: number[]; diag: number[] } {
  const m = J.length;
  const n = J[0].length;
  const grad = new Array<number>(n).fill(0);
  const diag = new Array<number>(n);

  for (let j = 0; j < n; j++) {
    let g = 0;
    let cSq = 0;
    for (let i = 0; i < m; i++) {
      g += J[i][j] * r[i];
      cSq += J[i][j] * J[i][j];
    }
    grad[j] = g;
    diag[j] = Math.max(Math.sqrt(cSq), 1.0);
  }
  return { grad, diag };
}

export interface NonlinearSolveOptions {
  readonly mode: "root" | "leastSquares";
  readonly tol?: number;
  readonly maxIter?: number;
}

/**
 * Solves F(x) = 0 (mode: "root") or minimizes 0.5 * ||F(x)||_2^2 (mode: "leastSquares")
 * for any F: R^n -> R^m using QR-backed Levenberg-Marquardt.
 */
export function solveNonlinearLM(
  evalResidual: (x: readonly number[]) => number[],
  x0: readonly number[],
  options: NonlinearSolveOptions,
  loc: SourceLoc
): number[] {
  const n = x0.length;
  if (n === 0) {
    throw new RuntimeError("Initial guess vector cannot be empty.", loc, "MathError");
  }

  const tol = options.tol ?? 1e-11;
  const maxIter = options.maxIter ?? 200;

  let x = [...x0];
  let r = evalResidual(x);
  const m = r.length;
  if (m === 0) {
    throw new RuntimeError("System function must return a non-empty Vector.", loc, "MathError");
  }

  let rNorm = norm2(r);
  if (rNorm <= tol) return x;

  let J = approxJacobianCentral(evalResidual, x, m);
  let { grad, diag } = computeGradAndScale(J, r);
  let lambda = 1e-6;
  let nu = 2.0;

  for (let iter = 0; iter < maxIter; iter++) {
    if (options.mode === "leastSquares" && maxAbs(grad) <= tol * Math.max(1, rNorm)) {
      return x;
    }

    let accepted = false;
    let tinyStep = false;
    const cost = 0.5 * rNorm * rNorm;

    for (let trial = 0; trial < 30; trial++) {
      const dx = solveDampedStepQR(J, r, lambda, diag);
      if (!dx) {
        lambda = Math.min(lambda * nu, 1e12);
        nu *= 2;
        continue;
      }

      if (maxAbs(dx) <= 1e-14 * (1 + maxAbs(x))) {
        tinyStep = true;
        break;
      }

      const xTrial = x.map((xi, i) => xi + dx[i]);
      let rTrial: number[] | undefined;
      try {
        rTrial = evalResidual(xTrial);
      } catch (err) {
        if (err instanceof RuntimeError && err.errorKind === "MathError") {
          rTrial = undefined;
        } else {
          throw err;
        }
      }

      if (!rTrial || rTrial.some((v) => !Number.isFinite(v))) {
        lambda *= nu;
        nu *= 2;
        if (lambda > 1e12) break;
        continue;
      }

      const rTrialNorm = norm2(rTrial);
      const costTrial = 0.5 * rTrialNorm * rTrialNorm;

      let predNormSq = 0;
      for (let i = 0; i < m; i++) {
        let linearVal = r[i];
        for (let j = 0; j < n; j++) linearVal += J[i][j] * dx[j];
        predNormSq += linearVal * linearVal;
      }
      const predRed = cost - 0.5 * predNormSq;
      const actRed = cost - costTrial;

      if (actRed > 0 && predRed > 0) {
        const rho = actRed / predRed;
        x = xTrial;
        r = rTrial;
        rNorm = rTrialNorm;
        lambda = Math.max(1e-15, lambda * Math.max(0.1, 1 - Math.pow(2 * rho - 1, 3)));
        nu = 2.0;
        accepted = true;
        break;
      }

      lambda *= nu;
      nu *= 2;
      if (lambda > 1e12) break;
    }

    if (rNorm <= tol) return x;
    if (tinyStep || !accepted) break;

    J = approxJacobianCentral(evalResidual, x, m);
    ({ grad, diag } = computeGradAndScale(J, r));
  }

  if (options.mode === "root") {
    if (rNorm <= Math.max(tol * 1e3, 1e-8)) return x;
    throw new RuntimeError(
      `solveSystem did not converge to a root (residual norm = ${rNorm.toExponential(3)}). For inconsistent overdetermined systems, use 'leastSquares'.`,
      loc,
      "MathError"
    );
  }

  if (maxAbs(grad) <= 1e-6 * Math.max(1, rNorm) || rNorm <= 1e-8) {
    return x;
  }
  throw new RuntimeError(
    `leastSquares did not converge (gradient norm = ${maxAbs(grad).toExponential(3)}).`,
    loc,
    "MathError"
  );
}
