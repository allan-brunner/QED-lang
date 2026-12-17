import { FuncOverload, SymbolEntry } from "./scope.js";
import { Type, Types, isNumeric, optionalOf, isOrdered } from "./types.js";

export interface BuiltinMemberInfo {
  readonly name: string;
  readonly type: Type;
  readonly doc: string;
  readonly mutating?: boolean;
  readonly throwsType?: Type;
}

const MathErrorType: Type = { kind: "Struct", name: "MathError" };
const ValueErrorType: Type = { kind: "Struct", name: "ValueError" };
const BoundsErrorType: Type = { kind: "Struct", name: "BoundsError" };

const fn = (
  params: readonly Type[],
  returnType: Type,
  throwsType?: Type
): Type => ({
  kind: "Function",
  params,
  returnType,
  hasParens: true,
  ...(throwsType ? { throwsType } : {}),
});

const constSym = (type: Type, doc?: string): SymbolEntry => ({
  type,
  isConst: true,
  ...(doc ? { doc } : {}),
});

const overloadedSym = (
  runtimeName: string,
  sigs: ReadonlyArray<{
    readonly params: readonly Type[];
    readonly returnType: Type;
    readonly throwsType?: Type;
    readonly doc?: string;
  }>
): SymbolEntry => {
  const first = sigs[0];
  return {
    type: fn(first.params, first.returnType, first.throwsType),
    isConst: true,
    doc: first.doc,
    overloads: sigs.map<FuncOverload>((s) => ({
      params: s.params,
      returnType: s.returnType,
      throwsType: s.throwsType,
      hasParens: true,
      mangledName: runtimeName,
      doc: s.doc,
    })),
  };
};

function defineModule(
  entries: Record<string, SymbolEntry>
): ReadonlyMap<string, SymbolEntry> {
  return new Map<string, SymbolEntry>(Object.entries(entries));
}

export const BUILTIN_MODULE_DOCS: ReadonlyMap<string, string> = new Map([
  ["io", "Standard console I/O and file access (`print`, `println`, `input`, `readFile`, `readLines`, `writeFile`, `appendFile`, `fileExists`)."],
  ["math", "Mathematical constants (`π`, `e`, `τ`), trig/hyperbolic, logs, rounding, and combinatorics."],
  ["linalg", "Linear algebra constructors, decompositions, and solvers (`identity`, `zeros`, `ones`, `zeroVec`, `linspace`, `diag`, `outer`, `rank`, `solve`, `lg`, `qr`)."],
  ["stats", "Descriptive statistics on numeric vectors (`mean`, `median`, `variance`, `sampleVariance`, `stddev`, `quantile`, `cov`, `corr`)."],
  ["random", "Seedable PRNG and distributions (`seed`, `rand`, `randRange`, `randInt`, `randNormal`, `randVec`)."],
  ["analysis", "Numerical calculus, root finding & system solvers (`deriv`, `nthDeriv`, `diff`, `integrate`, `findZero`, `newton`, `grad`, `jacobian`, `hessian`, `solveSystem`, `leastSquares`)."],
  ["plot", "2D function curves, complex curves, and scatter plots rendered in the IDE (`plot`, `plotFunc`, `plotComplex`, `scatter`, `plotLine`, `clearPlot`)."],
]);

export const BUILTIN_TYPE_DOCS: ReadonlyMap<string, string> = new Map([
  ["Int", "32-bit signed integer."],
  ["BigInt", "Arbitrary-precision signed integer."],
  ["Float", "32-bit IEEE 754 floating-point number."],
  ["Double", "64-bit IEEE 754 floating-point number."],
  ["Complex", "Complex number `a + bi` with 64-bit real and imaginary parts."],
  ["Boolean", "Logical truth value (`true` or `false`)."],
  ["String", "Immutable UTF-16 sequence of characters."],
  ["Void", "Absence of a return value (function return types only)."],
  ["None", "Empty optional literal value."],
  ["Vector", "Numeric vector `Vector<T>` (defaults to `Vector<Double>`). Literal: `<1, 2, 3>`."],
  ["Matrix", "2D numeric matrix `Matrix<T>` (defaults to `Matrix<Double>`). Literal: `<1, 2; 3, 4>`."],
  ["List", "Ordered dynamic array `List<T>`. Literal: `[1, 2, 3]` or `[1 to 5]`."],
  ["Set", "Unordered collection of unique elements `Set<T>`. Literal: `{1, 2, 3}`."],
  ["Map", "Key-value hash table `Map<K, V>`. Literal: `{\"a\": 1}`."],
  ["Deque", "Double-ended queue `Deque<T>` with O(1) front/back operations."],
  ["Heap", "Min-heap priority queue `Heap<T>` for orderable element types."],
]);

export const COLLECTION_CONSTRUCTOR_DOCS: ReadonlyMap<string, { signature: string; doc: string }> = new Map([
  ["List", { signature: "List(iterable?) -> List<T>", doc: "Creates an empty list or copies elements from an iterable." }],
  ["Set", { signature: "Set(iterable?) -> Set<T>", doc: "Creates an empty set or deduplicates elements from an iterable." }],
  ["Map", { signature: "Map(source?) -> Map<K, V>", doc: "Creates an empty map or shallow-copies an existing map." }],
  ["Deque", { signature: "Deque(iterable?) -> Deque<T>", doc: "Creates a double-ended queue, optionally seeded from an iterable." }],
  ["Heap", { signature: "Heap(iterable?) -> Heap<T>", doc: "Creates a min-heap priority queue, optionally seeded from an iterable." }],
]);

export const BUILTIN_MODULES: ReadonlyMap<string, ReadonlyMap<string, SymbolEntry>> =
  new Map<string, ReadonlyMap<string, SymbolEntry>>([
    [
      "math",
      defineModule({
        π: constSym(Types.Double, "Archimedes' constant π ≈ 3.141592653589793."),
        pi: constSym(Types.Double, "Archimedes' constant π ≈ 3.141592653589793."),
        e: constSym(Types.Double, "Euler's number e ≈ 2.718281828459045."),
        τ: constSym(Types.Double, "Full circle constant τ = 2π ≈ 6.283185307179586."),
        tau: constSym(Types.Double, "Full circle constant τ = 2π ≈ 6.283185307179586."),

        sin: constSym(fn([Types.Double], Types.Double), "Sine of an angle in radians."),
        cos: constSym(fn([Types.Double], Types.Double), "Cosine of an angle in radians."),
        tan: constSym(fn([Types.Double], Types.Double), "Tangent of an angle in radians."),
        asin: constSym(fn([Types.Double], Types.Double, MathErrorType), "Arcsine in radians in [-π/2, π/2] (throws `MathError` if outside `[-1, 1]`)."),
        acos: constSym(fn([Types.Double], Types.Double, MathErrorType), "Arccosine in radians in [0, π] (throws `MathError` if outside `[-1, 1]`)."),
        atan: constSym(fn([Types.Double], Types.Double), "Arctangent in radians, returning a value in [-π/2, π/2]."),
        sinh: constSym(fn([Types.Double], Types.Double), "Hyperbolic sine of `x`."),
        cosh: constSym(fn([Types.Double], Types.Double), "Hyperbolic cosine of `x`."),
        tanh: constSym(fn([Types.Double], Types.Double), "Hyperbolic tangent of `x`."),
        atan2: constSym(fn([Types.Double, Types.Double], Types.Double), "Angle in radians between the positive x-axis and `(x, y)` using `atan2(y, x)`."),
        exp: constSym(fn([Types.Double], Types.Double), "Exponential function e^x."),
        ln: constSym(fn([Types.Double], Types.Double, MathErrorType), "Natural logarithm base e (throws `MathError` if `x <= 0`)."),
        log10: constSym(fn([Types.Double], Types.Double, MathErrorType), "Base-10 logarithm (throws `MathError` if `x <= 0`)."),
        log2: constSym(fn([Types.Double], Types.Double, MathErrorType), "Base-2 logarithm (throws `MathError` if `x <= 0`)."),
        log: constSym(fn([Types.Double, Types.Double], Types.Double, MathErrorType), "Logarithm of `x` with custom `base` (throws `MathError` if `x <= 0`, `base <= 0`, or `base == 1`)."),

        floor: constSym(fn([Types.Double], Types.Int), "Largest integer less than or equal to `x`."),
        ceil: constSym(fn([Types.Double], Types.Int), "Smallest integer greater than or equal to `x`."),
        round: constSym(fn([Types.Double], Types.Int), "Rounds `x` to the nearest integer."),
        gcd: constSym(fn([Types.Int, Types.Int], Types.Int), "Greatest common divisor of two integers."),
        lcm: constSym(fn([Types.Int, Types.Int], Types.Int), "Least common multiple of two integers."),
        abs: overloadedSym("abs", [
          { params: [Types.Int], returnType: Types.Int, doc: "Absolute value of an `Int`." },
          { params: [Types.BigInt], returnType: Types.BigInt, doc: "Absolute value of a `BigInt`." },
          { params: [Types.Float], returnType: Types.Float, doc: "Absolute value of a `Float`." },
          { params: [Types.Double], returnType: Types.Double, doc: "Absolute value of a `Double`." },
          { params: [Types.Complex], returnType: Types.Double, doc: "Modulus (magnitude) `√(re² + im²)` of a `Complex` number." },
        ]),
        sqrt: overloadedSym("sqrt", [
          { params: [Types.Double], returnType: Types.Double, throwsType: MathErrorType, doc: "Principal real square root `√x` (throws `MathError` if `x < 0`)." },
          { params: [Types.Complex], returnType: Types.Complex, doc: "Principal complex square root (total; never throws)." },
        ]),
        radians: constSym(fn([Types.Double], Types.Double), "Converts an angle from degrees to radians (`deg · π / 180`)."),
        degrees: constSym(fn([Types.Double], Types.Double), "Converts an angle from radians to degrees (`rad · 180 / π`)."),
        min: overloadedSym("min", [
          { params: [Types.Int, Types.Int], returnType: Types.Int, doc: "Smaller of two `Int` values." },
          { params: [Types.BigInt, Types.BigInt], returnType: Types.BigInt, doc: "Smaller of two `BigInt` values." },
          { params: [Types.Float, Types.Float], returnType: Types.Float, doc: "Smaller of two `Float` values." },
          { params: [Types.Double, Types.Double], returnType: Types.Double, doc: "Smaller of two real numbers." },
        ]),
        max: overloadedSym("max", [
          { params: [Types.Int, Types.Int], returnType: Types.Int, doc: "Larger of two `Int` values." },
          { params: [Types.BigInt, Types.BigInt], returnType: Types.BigInt, doc: "Larger of two `BigInt` values." },
          { params: [Types.Float, Types.Float], returnType: Types.Float, doc: "Larger of two `Float` values." },
          { params: [Types.Double, Types.Double], returnType: Types.Double, doc: "Larger of two real numbers." },
        ]),
        hypot: constSym(fn([Types.Double, Types.Double], Types.Double), "Euclidean hypotenuse `√(x² + y²)` without intermediate overflow."),
        clamp: constSym(fn([Types.Double, Types.Double, Types.Double], Types.Double, ValueErrorType), "Clamps `x` to `[lo, hi]` (throws `ValueError` if `lo > hi`)."),
        sign: constSym(fn([Types.Double], Types.Int), "Returns `-1`, `0`, or `1` indicating the sign of `x`."),
        comb: constSym(fn([Types.Int, Types.Int], Types.Int, MathErrorType), "Binomial coefficient `C(n, k)` (throws `MathError` if `n < 0` or `k < 0`)."),
        perm: constSym(fn([Types.Int, Types.Int], Types.Int, MathErrorType), "Number of `k`-permutations `P(n, k)` (throws `MathError` if `n < 0` or `k < 0`)."),
        isPrime: constSym(fn([Types.Int], Types.Boolean), "Returns `true` if `n` is a prime integer."),
        divmod: overloadedSym("divmod", [
          {
            params: [Types.Int, Types.Int],
            returnType: { kind: "Tuple", elements: [Types.Int, Types.Int] },
            throwsType: MathErrorType,
            doc: "Returns `(a div b, a % b)` as an `(Int, Int)` tuple (throws `MathError` if `b == 0`).",
          },
          {
            params: [Types.BigInt, Types.BigInt],
            returnType: { kind: "Tuple", elements: [Types.BigInt, Types.BigInt] },
            throwsType: MathErrorType,
            doc: "Returns `(a div b, a % b)` as a `(BigInt, BigInt)` tuple (throws `MathError` if `b == 0`).",
          },
        ]),
      }),
    ],
    [
      "linalg",
      defineModule({
        identity: constSym(fn([Types.Int], { kind: "Matrix", element: Types.Double }, MathErrorType), "Creates an `n × n` identity matrix of `Double`s (throws `MathError` if `n <= 0`)."),
        zeros: constSym(fn([Types.Int, Types.Int], { kind: "Matrix", element: Types.Double }, MathErrorType), "Creates a `rows × cols` matrix filled with `0.0` (throws `MathError` if dimensions `<= 0`)."),
        ones: constSym(fn([Types.Int, Types.Int], { kind: "Matrix", element: Types.Double }, MathErrorType), "Creates a `rows × cols` matrix filled with `1.0` (throws `MathError` if dimensions `<= 0`)."),
        zeroVec: constSym(fn([Types.Int], { kind: "Vector", element: Types.Double }, MathErrorType), "Creates a zero vector of length `n` (throws `MathError` if `n < 0`)."),
        solve: constSym(
          fn(
            [{ kind: "Matrix", element: Types.Double }, { kind: "Vector", element: Types.Double }],
            { kind: "Vector", element: Types.Double },
            MathErrorType
          ),
          "Solves the linear system `A * x = b` (exact LU for square, QR least-squares for overdetermined, minimum-norm for underdetermined; throws `MathError` if singular or rank-deficient)."
        ),
        linspace: constSym(
          fn([Types.Double, Types.Double, Types.Int], { kind: "Vector", element: Types.Double }, ValueErrorType),
          "Creates a vector of `n` evenly spaced values from `start` to `end` inclusive (throws `ValueError` if `n < 0`)."
        ),
        diag: constSym(
          fn([{ kind: "Vector", element: Types.Double }], { kind: "Matrix", element: Types.Double }, MathErrorType),
          "Constructs a square diagonal matrix from vector `v` (throws `MathError` if `v` is empty)."
        ),
        outer: constSym(
          fn(
            [{ kind: "Vector", element: Types.Double }, { kind: "Vector", element: Types.Double }],
            { kind: "Matrix", element: Types.Double },
            MathErrorType
          ),
          "Computes the outer product matrix `u ⊗ v` with entries `u[i] * v[j]` (throws `MathError` if either vector is empty)."
        ),
        rank: constSym(
          fn([{ kind: "Matrix", element: Types.Double }], Types.Int),
          "Computes the numerical rank of real matrix `A`."
        ),
        lu: constSym(
          fn(
            [{ kind: "Matrix", element: Types.Double }],
            {
              kind: "Tuple",
              elements: [
                { kind: "Matrix", element: Types.Double },
                { kind: "Matrix", element: Types.Double },
                { kind: "Matrix", element: Types.Double },
              ],
            },
            MathErrorType
          ),
          "Partial-pivoting LU decomposition of a square real matrix `A`, returning `(P, L, U)` with `P * A ~= L * U`."
        ),
        qr: constSym(
          fn(
            [{ kind: "Matrix", element: Types.Double }],
            {
              kind: "Tuple",
              elements: [
                { kind: "Matrix", element: Types.Double },
                { kind: "Matrix", element: Types.Double },
              ],
            },
            MathErrorType
          ),
          "Reduced Householder QR decomposition of a real matrix `A`, returning `(Q, R)` with `Q * R ~= A` and `Q.T * Q ~= I`."
        ),
      }),
    ],
    [
      "analysis",
      (() => {
        const rToRThrowing = fn([Types.Double], Types.Double, MathErrorType);
        const vecD: Type = { kind: "Vector", element: Types.Double };
        const matD: Type = { kind: "Matrix", element: Types.Double };
        const vecToRThrowing = fn([vecD], Types.Double, MathErrorType);
        const vecToVecThrowing = fn([vecD], vecD, MathErrorType);

        return defineModule({
          deriv: constSym(
            fn([rToRThrowing], rToRThrowing),
            "Returns the derivative function `f'` as a `(Double) -> Double throws MathError`."
          ),
          nthDeriv: constSym(
            fn([rToRThrowing, Types.Int], rToRThrowing, MathErrorType),
            "Returns the `n`-th derivative function `f^(n)` (`n >= 0`; throws `MathError` if `n < 0`)."
          ),
          diff: constSym(
            fn([rToRThrowing, Types.Double], Types.Double, MathErrorType),
            "Evaluates the first derivative `f'(x)` at a single point `x` (throws `MathError` if non-finite)."
          ),
          integrate: constSym(
            fn([rToRThrowing, Types.Double, Types.Double], Types.Double, MathErrorType),
            "Computes the definite integral `∫_a^b f(x) dx` using adaptive Simpson's rule (throws `MathError` if non-finite)."
          ),
          findZero: constSym(
            fn([rToRThrowing, Types.Double, Types.Double], Types.Double, MathErrorType),
            "Finds a root `f(x) = 0` on `[a, b]` using Brent's method (requires a sign change; throws `MathError` otherwise)."
          ),
          newton: constSym(
            fn([rToRThrowing, Types.Double], Types.Double, MathErrorType),
            "Finds a root `f(x) = 0` near initial guess `x0` using Newton-Raphson (throws `MathError` if non-convergent)."
          ),
          grad: constSym(
            fn([vecToRThrowing, vecD], vecD, MathErrorType),
            "Computes the gradient vector `∇f(x)` of a scalar field `f: Vector<Double> -> Double`."
          ),
          jacobian: constSym(
            fn([vecToVecThrowing, vecD], matD, MathErrorType),
            "Computes the Jacobian matrix `J_f(x)` of a vector field `f: Vector<Double> -> Vector<Double>` (throws `MathError` on empty vectors)."
          ),
          hessian: constSym(
            fn([vecToRThrowing, vecD], matD, MathErrorType),
            "Computes the Hessian matrix `H_f(x)` of second partial derivatives for `f: Vector<Double> -> Double` (throws `MathError` on empty vector)."
          ),
          solveSystem: overloadedSym("solveSystem", [
            {
              params: [vecToVecThrowing, vecD],
              returnType: vecD,
              throwsType: MathErrorType,
              doc: "Solves `F(x) = 0` for `F: R^n -> R^m` starting from `x0` using damped Levenberg-Marquardt (throws `MathError` if no root is found).",
            },
            {
              params: [vecToVecThrowing, vecD, vecD],
              returnType: vecD,
              throwsType: MathErrorType,
              doc: "Solves `F(x) = target` for `F: R^n -> R^m` starting from `x0` using damped Levenberg-Marquardt (throws `MathError` if no root is found).",
            },
          ]),
          leastSquares: overloadedSym("leastSquares", [
            {
              params: [vecToVecThrowing, vecD],
              returnType: vecD,
              throwsType: MathErrorType,
              doc: "Minimizes `0.5 * ||F(x)||^2` for `F: R^n -> R^m` starting from `x0` using Levenberg-Marquardt (ideal for overdetermined nonlinear fits).",
            },
            {
              params: [vecToVecThrowing, vecD, vecD],
              returnType: vecD,
              throwsType: MathErrorType,
              doc: "Minimizes `0.5 * ||F(x) - target||^2` for `F: R^n -> R^m` starting from `x0` using Levenberg-Marquardt.",
            },
          ]),
        });
      })(),
    ],
    [
      "io",
      defineModule({
        print: constSym(fn([Types.Any], Types.Void), "Writes any value to stdout without a trailing newline."),
        println: constSym(fn([Types.Any], Types.Void), "Writes any value to stdout followed by a newline."),
        input: constSym(fn([], Types.String), "Reads a line of text from standard input."),
        readFile: constSym(
          fn([Types.String], Types.String, ValueErrorType),
          "Reads the full UTF-8 text content of a file (with `\\r\\n` normalized to `\\n`; throws `ValueError` if unreadable)."
        ),
        readLines: constSym(
          fn([Types.String], { kind: "List", element: Types.String }, ValueErrorType),
          "Reads a file and returns its lines as a `List<String>` (throws `ValueError` if unreadable)."
        ),
        fileExists: constSym(
          fn([Types.String], Types.Boolean),
          "Returns `true` if a readable file exists at `path`."
        ),
        writeFile: constSym(
          fn([Types.String, Types.String], Types.Void, ValueErrorType),
          "Writes UTF-8 text to `path`, creating or overwriting the file (throws `ValueError` if writing fails)."
        ),
        appendFile: constSym(
          fn([Types.String, Types.String], Types.Void, ValueErrorType),
          "Appends UTF-8 text to `path`, creating the file if it does not exist (throws `ValueError` if writing fails)."
        ),
      }),
    ],
    [
      "plot",
      (() => {
        const rToRThrowing = fn([Types.Double], Types.Double, MathErrorType);
        const rToCThrowing = fn([Types.Double], Types.Complex, MathErrorType);
        return defineModule({
          plot: constSym(
            fn([rToRThrowing, Types.Double, Types.Double], Types.Void, MathErrorType),
            "Plots a real function `f(x)` over `[xMin, xMax]` (throws `MathError` if `xMin >= xMax`)."
          ),
          plotFunc: constSym(
            fn([rToRThrowing], Types.Void),
            "Plots a real function `f(x)` over the default domain `[-10, 10]`."
          ),
          plotComplex: constSym(
            fn([rToCThrowing, Types.Double, Types.Double], Types.Void, MathErrorType),
            "Plots a complex-valued curve `f(t)` in the complex plane `(Re, Im)` for `t` in `[tMin, tMax]` (throws `MathError` if `tMin >= tMax`)."
          ),
          scatter: constSym(
            fn([Types.Any, Types.Any], Types.Void, ValueErrorType),
            "Plots `(xs[i], ys[i])` points from any numeric `List` or `Vector` (throws `ValueError` if lengths differ)."
          ),
          plotLine: constSym(
            fn([Types.Any, Types.Any], Types.Void, ValueErrorType),
            "Plots a connected polyline through `(xs[i], ys[i])` from any numeric `List` or `Vector` (throws `ValueError` if lengths differ)."
          ),
          clearPlot: constSym(
            fn([], Types.Void),
            "Clears all currently plotted series."
          ),
        });
      })(),
    ],
    [
      "stats",
      (() => {
        const vecD: Type = { kind: "Vector", element: Types.Double };
        return defineModule({
          mean: constSym(fn([vecD], Types.Double, MathErrorType), "Arithmetic mean of a non-empty vector."),
          median: constSym(fn([vecD], Types.Double, MathErrorType), "Median (50th percentile) of a non-empty vector."),
          variance: constSym(fn([vecD], Types.Double, MathErrorType), "Population variance `1/n · Σ(x_i - μ)²`."),
          sampleVariance: constSym(fn([vecD], Types.Double, MathErrorType), "Unbiased sample variance `1/(n-1) · Σ(x_i - μ)²` (requires `n >= 2`)."),
          stddev: constSym(fn([vecD], Types.Double, MathErrorType), "Population standard deviation `√variance(v)`."),
          quantile: constSym(fn([vecD, Types.Double], Types.Double, MathErrorType), "Linearly interpolated quantile at probability `p` in `[0, 1]`."),
          cov: constSym(fn([vecD, vecD], Types.Double, MathErrorType), "Population covariance between two equal-length non-empty vectors."),
          corr: constSym(fn([vecD, vecD], Types.Double, MathErrorType), "Pearson correlation coefficient in `[-1, 1]` between two equal-length vectors."),
        });
      })(),
    ],
    [
      "random",
      defineModule({
        seed: constSym(fn([Types.Int], Types.Void), "Seeds the pseudo-random number generator for reproducible sequences."),
        rand: constSym(fn([], Types.Double), "Returns a uniform random `Double` in `[0, 1)`."),
        randRange: constSym(fn([Types.Double, Types.Double], Types.Double, ValueErrorType), "Returns a uniform random `Double` in `[lo, hi)` (throws `ValueError` if `lo > hi`)."),
        randInt: constSym(fn([Types.Int, Types.Int], Types.Int, ValueErrorType), "Returns a uniform random `Int` in `[lo, hi]` inclusive (throws `ValueError` if `lo > hi`)."),
        randNormal: constSym(fn([Types.Double, Types.Double], Types.Double, ValueErrorType), "Samples a Gaussian normal variable `N(mean, stddev²)` (throws `ValueError` if `stddev < 0`)."),
        randVec: constSym(fn([Types.Int], { kind: "Vector", element: Types.Double }, ValueErrorType), "Returns a `Vector<Double>` of `n` uniform random values in `[0, 1)`."),
      }),
    ],
  ]);

export function getBuiltinMembers(objType: Type): BuiltinMemberInfo[] {
  const members: BuiltinMemberInfo[] = [];

  if (objType.kind === "Optional") {
    members.push(
      { name: "isNone", type: Types.Boolean, doc: "True if this optional holds `None`." },
      { name: "isSome", type: Types.Boolean, doc: "True if this optional holds a value." },
      { name: "unwrap", type: fn([], objType.inner, ValueErrorType), doc: "Returns the inner value, or throws `ValueError` if `None`." },
      { name: "unwrapOr", type: fn([objType.inner], objType.inner), doc: "Returns the inner value, or the provided fallback if `None`." }
    );
  } else if (isNumeric(objType)) {
    const isComplex = objType.kind === "Primitive" && objType.name === "Complex";
    members.push(
      {
        name: "sqrt",
        type: isComplex ? Types.Complex : Types.Double,
        doc: isComplex ? "Principal complex square root (total; never throws)." : "Principal real square root (throws `MathError` if negative).",
        ...(isComplex ? {} : { throwsType: MathErrorType }),
      },
      { name: "abs", type: isComplex ? Types.Double : objType, doc: isComplex ? "Modulus (magnitude) √(re² + im²)." : "Absolute value." }
    );
    if (!isComplex) {
      members.push(
        { name: "toInt", type: Types.Int, doc: "Truncates to a 32-bit `Int`." },
        { name: "toBigInt", type: Types.BigInt, doc: "Truncates to a `BigInt`." },
        { name: "toFloat", type: Types.Float, doc: "Converts to a 32-bit `Float`." },
        { name: "toDouble", type: Types.Double, doc: "Converts to a 64-bit `Double`." }
      );
    }
    members.push({ name: "toComplex", type: Types.Complex, doc: "Converts to a `Complex` number." });
    if (isComplex) {
      members.push(
        { name: "re", type: Types.Double, doc: "Real component of the complex number." },
        { name: "im", type: Types.Double, doc: "Imaginary component of the complex number." },
        { name: "arg", type: Types.Double, doc: "Phase angle (argument) in radians." },
        { name: "conj", type: Types.Complex, doc: "Complex conjugate `re - im·i`." }
      );
    }
  } else if (objType.kind === "Primitive" && objType.name === "String") {
    members.push(
      { name: "length", type: Types.Int, doc: "Number of UTF-16 code units in the string." },
      { name: "isEmpty", type: Types.Boolean, doc: "True if the string has length 0." },
      { name: "upper", type: Types.String, doc: "Returns an uppercase copy of the string." },
      { name: "lower", type: Types.String, doc: "Returns a lowercase copy of the string." },
      { name: "trim", type: Types.String, doc: "Removes leading and trailing whitespace." },
      { name: "contains", type: fn([Types.String], Types.Boolean), doc: "Checks whether the substring appears in this string." },
      { name: "startsWith", type: fn([Types.String], Types.Boolean), doc: "Checks whether the string starts with the given prefix." },
      { name: "endsWith", type: fn([Types.String], Types.Boolean), doc: "Checks whether the string ends with the given suffix." },
      { name: "split", type: fn([Types.String], { kind: "List", element: Types.String }), doc: "Splits the string around every occurrence of the separator." },
      { name: "lines", type: { kind: "List", element: Types.String }, doc: "Splits the string into lines (`\\n` or `\\r\\n`), omitting a single trailing newline." },
      { name: "toInt", type: Types.Int, throwsType: ValueErrorType, doc: "Parses a base-10 integer string into an `Int` (throws `ValueError` if invalid)." },
      { name: "toBigInt", type: Types.BigInt, throwsType: ValueErrorType, doc: "Parses a base-10 integer string into a `BigInt` (throws `ValueError` if invalid)." },
      { name: "toDouble", type: Types.Double, throwsType: ValueErrorType, doc: "Parses a floating-point string into a `Double` (throws `ValueError` if invalid)." },
      { name: "replace", type: fn([Types.String, Types.String], Types.String), doc: "Replaces all occurrences of `search` with `replacement`." },
      { name: "indexOf", type: fn([Types.String], Types.Int), doc: "Returns the first index of `substring`, or `-1` if not found." },
      { name: "trimStart", type: Types.String, doc: "Removes leading whitespace." },
      { name: "trimEnd", type: Types.String, doc: "Removes trailing whitespace." },
      { name: "repeat", type: fn([Types.Int], Types.String, ValueErrorType), doc: "Repeats this string `n` times (throws `ValueError` if `n < 0`)." },
      { name: "padLeft", type: fn([Types.Int, Types.String], Types.String), doc: "Pads the start of the string with `fill` until it reaches `width`." },
      { name: "padRight", type: fn([Types.Int, Types.String], Types.String), doc: "Pads the end of the string with `fill` until it reaches `width`." },
    );
  } else if (objType.kind === "Vector") {
    const isComplex = objType.element.kind === "Primitive" && objType.element.name === "Complex";
    const vecTarget: Type = { kind: "Vector", element: isComplex ? Types.Complex : Types.Double };
    members.push(
      { name: "length", type: Types.Int, doc: "Number of components in the vector." },
      { name: "norm", type: Types.Double, doc: "Euclidean (L2) norm `‖v‖`." },
      { name: "sum", type: objType.element, doc: "Sum of all vector components." },
      { name: "unit", type: vecTarget, throwsType: MathErrorType, doc: "Normalized unit vector `v / ‖v‖` (throws `MathError` on zero vector)." },
      { name: "dot", type: fn([vecTarget], isComplex ? Types.Complex : Types.Double, MathErrorType), doc: "Dot product with another vector of equal length (throws `MathError` on dimension mismatch)." },
      { name: "map", type: fn([fn([objType.element], Types.Double)], { kind: "Vector", element: Types.Double }), doc: "Returns a new vector by applying numeric `fn` to each element." },
      { name: "filter", type: fn([fn([objType.element], Types.Boolean)], objType), doc: "Returns a new vector containing elements where `pred(x)` is `true`." },
      { name: "reduce", type: fn([Types.Any, fn([Types.Any, objType.element], Types.Any)], Types.Any), doc: "Folds vector elements from left to right starting at `initial`." },
      { name: "any", type: fn([fn([objType.element], Types.Boolean)], Types.Boolean), doc: "Returns `true` if any element satisfies `pred`." },
      { name: "all", type: fn([fn([objType.element], Types.Boolean)], Types.Boolean), doc: "Returns `true` if every element satisfies `pred`." },
      { name: "forEach", type: fn([fn([objType.element], Types.Void)], Types.Void), doc: "Invokes `fn` on each element in order." },
      { name: "appending", type: fn([objType.element], objType), doc: "Returns a new vector with the element appended (works on `const` vectors)." },
      { name: "prod", type: objType.element, doc: "Product of all vector components (returns 1 for an empty vector)." },
      { name: "mean", type: isComplex ? Types.Complex : Types.Double, throwsType: MathErrorType, doc: "Arithmetic mean of all vector components (throws `MathError` if empty)." },
      ...(isOrdered(objType.element)
        ? [
          { name: "min", type: objType.element, throwsType: ValueErrorType, doc: "Minimum component of the vector (throws `ValueError` if empty)." },
          { name: "max", type: objType.element, throwsType: ValueErrorType, doc: "Maximum component of the vector (throws `ValueError` if empty)." },
        ]
        : []),
      { name: "count", type: fn([fn([objType.element], Types.Boolean)], Types.Int), doc: "Counts how many elements satisfy `pred`." },
      { name: "enumerate", type: fn([], { kind: "List", element: { kind: "Tuple", elements: [Types.Int, objType.element] } }), doc: "Returns a `List<(Int, T)>` of `(index, value)` pairs." },
      { name: "zip", type: fn([Types.Any], { kind: "List", element: { kind: "Tuple", elements: [objType.element, Types.Any] } }), doc: "Pairs elements of this vector with another `Vector` or `List` up to the shorter length." },
    );
  } else if (objType.kind === "Matrix") {
    const isComplex = objType.element.kind === "Primitive" && objType.element.name === "Complex";
    members.push(
      { name: "rows", type: Types.Int, doc: "Number of rows in the matrix." },
      { name: "cols", type: Types.Int, doc: "Number of columns in the matrix." },
      { name: "T", type: objType, doc: "Matrix transpose (shorthand for `.transpose`)." },
      { name: "transpose", type: objType, doc: "Returns the transposed matrix." },
      { name: "trace", type: objType.element, throwsType: MathErrorType, doc: "Sum of diagonal entries (throws `MathError` if non-square)." },
      { name: "det", type: objType.element, throwsType: MathErrorType, doc: "Determinant (throws `MathError` if non-square)." },
      { name: "inv", type: { kind: "Matrix", element: isComplex ? Types.Complex : Types.Double }, throwsType: MathErrorType, doc: "Multiplicative inverse `M⁻¹` (throws `MathError` if non-square or singular)." },
      { name: "map", type: fn([fn([objType.element], Types.Double)], { kind: "Matrix", element: Types.Double }), doc: "Returns a new matrix by applying numeric `fn` to every cell." },
    );
  } else if (objType.kind === "List") {
    members.push(
      { name: "length", type: Types.Int, doc: "Number of elements in the list." },
      { name: "isEmpty", type: Types.Boolean, doc: "True if the list contains no elements." },
      { name: "first", type: optionalOf(objType.element), doc: "First element as an optional, or `None` if empty." },
      { name: "last", type: optionalOf(objType.element), doc: "Last element as an optional, or `None` if empty." },
      { name: "push", type: fn([objType.element], Types.Void), doc: "Appends an element to the end of the list.", mutating: true },
      { name: "pop", type: fn([], optionalOf(objType.element)), doc: "Removes and returns the last element, or `None` if empty.", mutating: true },
      { name: "contains", type: fn([objType.element], Types.Boolean), doc: "Checks whether the list contains an equal element." },
      { name: "reverse", type: fn([], objType), doc: "Returns a new list with elements in reverse order." },
      { name: "map", type: fn([fn([objType.element], Types.Any)], { kind: "List", element: Types.Any }), doc: "Returns a new list by applying `fn` to each element (`list.map(x => ...)`)." },
      { name: "flatMap", type: fn([fn([objType.element], { kind: "List", element: Types.Any })], { kind: "List", element: Types.Any }), doc: "Maps each element to a list and flattens the results into one list." },
      { name: "filter", type: fn([fn([objType.element], Types.Boolean)], objType), doc: "Returns a new list containing only elements where `pred(x)` is `true`." },
      { name: "reduce", type: fn([Types.Any, fn([Types.Any, objType.element], Types.Any)], Types.Any), doc: "Folds elements from left to right starting at `initial` (`list.reduce(0, (acc, x) => acc + x)`)." },
      { name: "any", type: fn([fn([objType.element], Types.Boolean)], Types.Boolean), doc: "Returns `true` if any element satisfies `pred`." },
      { name: "all", type: fn([fn([objType.element], Types.Boolean)], Types.Boolean), doc: "Returns `true` if every element satisfies `pred`." },
      { name: "find", type: fn([fn([objType.element], Types.Boolean)], optionalOf(objType.element)), doc: "Returns the first element satisfying `pred`, or `None`." },
      { name: "forEach", type: fn([fn([objType.element], Types.Void)], Types.Void), doc: "Invokes `fn` on each element in order." },
      { name: "appending", type: fn([objType.element], objType), doc: "Returns a new list with the element appended (works on `const` lists)." },
      { name: "concat", type: fn([objType], objType), doc: "Returns a new list concatenating this list with `other`." },
      { name: "join", type: fn([Types.String], Types.String), doc: "Formats each element with `.toString` and joins them with `sep`." },
      { name: "indexOf", type: fn([objType.element], Types.Int), doc: "Returns the index of the first equal element, or `-1` if not found." },
      { name: "insert", type: fn([Types.Int, objType.element], Types.Void, BoundsErrorType), doc: "Inserts `item` at `index` (throws `BoundsError` if out of `[0, length]`).", mutating: true },
      { name: "removeAt", type: fn([Types.Int], objType.element, BoundsErrorType), doc: "Removes and returns the element at `index` (throws `BoundsError` if out of bounds).", mutating: true },
      { name: "take", type: fn([Types.Int], objType), doc: "Returns a new list containing at most the first `n` elements." },
      { name: "drop", type: fn([Types.Int], objType), doc: "Returns a new list skipping the first `n` elements." },
      { name: "count", type: fn([fn([objType.element], Types.Boolean)], Types.Int), doc: "Counts how many elements satisfy `pred`." },
      { name: "clear", type: fn([], Types.Void), doc: "Removes all elements from the list.", mutating: true },
      ...(isNumeric(objType.element)
        ? (() => {
          const isComplex =
            objType.element.kind === "Primitive" && objType.element.name === "Complex";
          return [
            { name: "sum", type: objType.element, doc: "Sum of all elements (returns `0` for an empty list)." },
            { name: "prod", type: objType.element, doc: "Product of all elements (returns `1` for an empty list)." },
            {
              name: "mean",
              type: isComplex ? Types.Complex : Types.Double,
              throwsType: MathErrorType,
              doc: "Arithmetic mean of all elements (throws `MathError` if empty).",
            },
          ];
        })()
        : []),
      ...(isOrdered(objType.element)
        ? [
          { name: "min", type: optionalOf(objType.element), doc: "Minimum element as an optional, or `None` if empty." },
          { name: "max", type: optionalOf(objType.element), doc: "Maximum element as an optional, or `None` if empty." },
          { name: "sorted", type: fn([], objType), doc: "Returns a new list sorted in ascending order." },
        ]
        : []),
      { name: "sortedBy", type: fn([fn([objType.element, objType.element], Types.Boolean)], objType), doc: "Returns a new list sorted using comparator `before(a, b)`." },
      { name: "enumerate", type: fn([], { kind: "List", element: { kind: "Tuple", elements: [Types.Int, objType.element] } }), doc: "Returns a `List<(Int, T)>` of `(index, value)` pairs." },
      { name: "zip", type: fn([Types.Any], { kind: "List", element: { kind: "Tuple", elements: [objType.element, Types.Any] } }), doc: "Pairs elements of this list with another `List` or `Vector` up to the shorter length." },
      ...(objType.element.kind === "Tuple" && objType.element.elements.length === 2
        ? [{
          name: "unzip",
          type: fn([], {
            kind: "Tuple",
            elements: [
              { kind: "List", element: objType.element.elements[0] },
              { kind: "List", element: objType.element.elements[1] },
            ],
          }),
          doc: "Splits a `List<(A, B)>` into a `(List<A>, List<B>)` tuple.",
        }]
        : []),
    );
  } else if (objType.kind === "Set") {
    members.push(
      { name: "length", type: Types.Int, doc: "Number of unique elements in the set." },
      { name: "isEmpty", type: Types.Boolean, doc: "True if the set is empty." },
      { name: "add", type: fn([objType.element], Types.Void), doc: "Inserts an element into the set.", mutating: true },
      { name: "remove", type: fn([objType.element], Types.Boolean), doc: "Removes an element and returns `true` if it was present.", mutating: true },
      { name: "contains", type: fn([objType.element], Types.Boolean), doc: "Checks whether the element is in the set." },
      { name: "map", type: fn([fn([objType.element], Types.Any)], { kind: "Set", element: Types.Any }), doc: "Returns a new set by applying `fn` to each element." },
      { name: "filter", type: fn([fn([objType.element], Types.Boolean)], objType), doc: "Returns a new set containing elements where `pred(x)` is `true`." },
      { name: "any", type: fn([fn([objType.element], Types.Boolean)], Types.Boolean), doc: "Returns `true` if any element satisfies `pred`." },
      { name: "all", type: fn([fn([objType.element], Types.Boolean)], Types.Boolean), doc: "Returns `true` if every element satisfies `pred`." },
      { name: "forEach", type: fn([fn([objType.element], Types.Void)], Types.Void), doc: "Invokes `fn` on each element." },
      { name: "count", type: fn([fn([objType.element], Types.Boolean)], Types.Int), doc: "Counts how many elements satisfy `pred`." },
      { name: "clear", type: fn([], Types.Void), doc: "Removes all elements from the set.", mutating: true },
    );
  } else if (objType.kind === "Deque") {
    members.push(
      { name: "length", type: Types.Int, doc: "Number of elements in the deque." },
      { name: "isEmpty", type: Types.Boolean, doc: "True if the deque is empty." },
      { name: "front", type: optionalOf(objType.element), doc: "Front element as an optional, or `None` if empty." },
      { name: "back", type: optionalOf(objType.element), doc: "Back element as an optional, or `None` if empty." },
      { name: "pushFront", type: fn([objType.element], Types.Void), doc: "Inserts an element at the front.", mutating: true },
      { name: "pushBack", type: fn([objType.element], Types.Void), doc: "Appends an element at the back.", mutating: true },
      { name: "popFront", type: fn([], optionalOf(objType.element)), doc: "Removes and returns the front element, or `None` if empty.", mutating: true },
      { name: "popBack", type: fn([], optionalOf(objType.element)), doc: "Removes and returns the back element, or `None` if empty.", mutating: true },
      { name: "contains", type: fn([objType.element], Types.Boolean), doc: "Checks whether an equal element is in the deque." },
      { name: "clear", type: fn([], Types.Void), doc: "Removes all elements from the deque.", mutating: true },
    );
  } else if (objType.kind === "Heap") {
    members.push(
      { name: "length", type: Types.Int, doc: "Number of elements in the min-heap." },
      { name: "isEmpty", type: Types.Boolean, doc: "True if the heap is empty." },
      { name: "peek", type: optionalOf(objType.element), doc: "Smallest element without removing it, or `None` if empty." },
      { name: "push", type: fn([objType.element], Types.Void), doc: "Inserts an element while maintaining min-heap order.", mutating: true },
      { name: "pop", type: fn([], optionalOf(objType.element)), doc: "Removes and returns the smallest element, or `None` if empty.", mutating: true },
      { name: "toList", type: fn([], { kind: "List", element: objType.element }), doc: "Returns all elements in ascending sorted order." },
      { name: "clear", type: fn([], Types.Void), doc: "Removes all elements from the heap.", mutating: true },
    );
  } else if (objType.kind === "Map") {
    members.push(
      { name: "length", type: Types.Int, doc: "Number of key-value entries in the map." },
      { name: "isEmpty", type: Types.Boolean, doc: "True if the map has no entries." },
      { name: "keys", type: { kind: "List", element: objType.key }, doc: "List of all keys in insertion order." },
      { name: "values", type: { kind: "List", element: objType.value }, doc: "List of all values in insertion order." },
      { name: "get", type: fn([objType.key], optionalOf(objType.value)), doc: "Returns the value for `key` as an optional, or `None`." },
      { name: "remove", type: fn([objType.key], optionalOf(objType.value)), doc: "Deletes `key` and returns its previous value, or `None`.", mutating: true },
      { name: "set", type: fn([objType.key, objType.value], Types.Void), doc: "Inserts or updates the value for `key`.", mutating: true },
      { name: "has", type: fn([objType.key], Types.Boolean), doc: "True if `key` exists in the map." },
      { name: "clear", type: fn([], Types.Void), doc: "Removes all elements from the set.", mutating: true },
      { name: "entries", type: { kind: "List", element: { kind: "Tuple", elements: [objType.key, objType.value] } }, doc: "List of `(key, value)` pairs in insertion order." },
    );
  } else if (objType.kind === "Tuple") {
    objType.elements.forEach((el, i) => {
      members.push({ name: String(i), type: el, doc: `Element ${i} of this tuple.` });
    });
    members.push({ name: "length", type: Types.Int, doc: "Number of elements in the tuple." });
  }

  if (!(objType.kind === "Primitive" && (objType.name === "Void" || objType.name === "Never"))) {
    members.push({ name: "toString", type: Types.String, doc: "Formats this value as a `String`." });
  }

  return members;
}

export function isBuiltinEntry(name: string, entry: SymbolEntry): boolean {
  for (const mod of BUILTIN_MODULES.values()) {
    if (mod.get(name) === entry) return true;
  }
  return false;
}

export function lookupBuiltinMemberInfo(objType: Type, name: string): BuiltinMemberInfo | undefined {
  return getBuiltinMembers(objType).find((m) => m.name === name);
}

export function lookupBuiltinMember(objType: Type, name: string): Type | undefined {
  return lookupBuiltinMemberInfo(objType, name)?.type;
}
