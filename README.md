# QED
> A math-first programming language where `2.001 = 2` counts as a proof

**QED** is a statically typed, expression-oriented programming language built for mathematical computing, complete with a custom bytecode compiler, stack-based VM, CLI/REPL, and pure-Canvas Web IDE.

---

## Highlights

* **Math-First Ergonomics:** Full numeric tower (`Int` → `BigInt` → `Float` → `Double` → `Complex`), Greek identifiers (`π`, `τ`, `φ`), implicit multiplication (`2π`), postfix factorial (`25!`), approximate equality with configurable tolerance (`~=` with `within` / `±`), and first-class `Vector<T>` & `Matrix<T>` algebra (`*`, `cross`, `.T`, `.det`, `.trace`, `.inv`, `**`).
* **Expression-Oriented Control Flow:** Blocks, `if`/`else`, `while`/`for` (yielding `T?` via `break <value>`), exhaustive `match`, and `try / catch / finally` all evaluate to typed values.
* **Syntactic Type Soundness:** Designed around Progress and Preservation, no unchecked casts, null-safe optionals (`T?`), centralized widening coercions, definite initialization across hoisting and constructors, static overload resolution, and representation-preserving method overrides.
* **Mutable Value Semantics & Deep `const`:** Built-in collections (`List`, `Set`, `Map`, `Deque`, `Heap`) and linear-algebra types (`Vector`, `Matrix`) copy independently across assignments, calls, and returns, and `const` enforces deep immutability. User `class` instances use reference semantics with single inheritance and `super`.
* **Clean Typed `throws` & `match`-Style `try / catch / finally`:** Functions declare a single checked error type (`throws MathError`) with zero `?` or `try` clutter inside formulas. Built-in `Error` subclasses (`MathError`, `BoundsError`, `ValueError`) make math/bounds traps catchable while keeping VM resource limits (`maxSteps`, stack overflow) fatal.
* **Canvas IDE & IntelliSense:** Web Worker execution, live lexer/parser/typechecker diagnostics, context-aware autocomplete, and `///` hover documentation cards.

---

## Quick Taste

```qed
import "io";
import "math";
import "linalg";

/// Solves A * x = b, explicitly declaring that it may throw MathError.
func solve(A: Matrix, b: Vector): Vector throws MathError {
  if A.det ~= 0 within 1e-12 {
    throw MathError("Matrix is singular");
  }
  return A.inv * b;
}

// Clean math composition: no '?' or 'try' noise needed inside formulas
func leastSquares(A: Matrix, b: Vector): Vector throws MathError =>
  solve(A.T * A, A.T * b);

// Mutable value semantics + deep const immutability
const base: List<Int> = [1 to 5];
let copy = base;
copy.push(10);
println("base = " + base + ", copy = " + copy); // [1, 2, 3, 4, 5], [1, 2, 3, 4, 5, 10]

// Approximate equality with dynamic tolerance
println("2.0001 ~= 2 ± 1e-4 -> " + (2.0001 ~= 2 ± 1e-4));

// Expression-oriented, match-style error recovery
const singular = <1.0, 2.0; 2.0, 4.0>;
let x = try {
  leastSquares(singular, <1.0, 2.0>)
} catch {
  e: MathError => {
    println("Recovered: " + e.message);
    zeroVec(2)
  }
} finally {
  println("Done.");
};

```

---

## Built-in Modules & Types

| Module / Category | Highlights |
| --- | --- |
| **`"io"`** | `print`, `println`, `input` |
| **`"math"`** | `π`/`pi`, `τ`/`tau`, `e`, `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `atan2`, `exp`, `ln`, `log10`, `floor`, `ceil`, `round`, `gcd`, `lcm`, `min`, `max` |
| **`"linalg"`** | `identity`, `zeros`, `ones`, `zeroVec` |
| **Collections** | `List<T>`, `Set<T>` (`union`, `inter`, `\`), `Map<K, V>`, `Deque<T>`, `Heap<T>`, dynamic ranges (`[0 to 10 by 2]`, `[0 until 5]`) |
| **Errors** | `Error` (`const message: String`), `MathError`, `BoundsError`, `ValueError` |

See [`Grammar.md`](https://github.com/allan-brunner/QED-lang/blob/main/Grammar.md) for the full EBNF grammar.

---

## Development

```bash
# Install dependencies
npm install

# Run the unit & soundness test suite
npm run test

# Build the CLI / REPL
npm run build:cli

# Build the Web IDE bundle
npm run build:ide

```