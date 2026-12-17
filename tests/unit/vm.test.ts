import { describe, it, expect } from "vitest";
import { analyze } from "../../src/core/analyzer.js";
import { Compiler } from "../../src/compiler/compiler.js";
import { disassembleChunk } from "../../src/vm/disassembler.js";
import { RuntimeError, VM } from "../../src/vm/vm.js";
import { tokenize } from "../../src/core/lexer.js";
import { Parser } from "../../src/core/parser.js";

function runQED(code: string) {
  const analysis = analyze(code);
  expect(analysis.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const proto = new Compiler().compileProgram(analysis.ast, false, analysis);
  const output: string[] = [];
  const vm = new VM({ stdout: (line) => output.push(line) });
  vm.run(proto);
  return { vm, output, proto };
}

function runQEDWithModules(code: string, modules: Record<string, string>) {
  const loader = (path: string) => {
    const src = modules[path];
    return src !== undefined ? new Parser(tokenize(src)).parseProgram() : undefined;
  };
  const analysis = analyze(code, { moduleLoader: loader });
  expect(analysis.diagnostics).toEqual([]);
  const proto = new Compiler().compileProgram(analysis.ast, false, analysis);
  const output: string[] = [];
  const vm = new VM({ stdout: (line) => output.push(line) });
  vm.run(proto);
  return { vm, output, proto };
}

describe("VM & Compiler - arithmetic, io, runtime errors", () => {
  it("evaluates arithmetic, implicit multiplication, division, factorial, and complex math", () => {
    const { vm } = runQED(`
      let a = 2 + 3 * 4;
      let b = 2(3 + 4);
      let c = 5 / 2;
      let d = 5 div 2;
      let e = 5!;
      let z = (3 + 4i) * (1 - 2i);
      let mag = (3 + 4i).abs;
      let big: BigInt = 20;
      let bigFact = big!;
    `);

    expect(vm.getGlobal("a")).toEqual({ kind: "Int", value: 14 });
    expect(vm.getGlobal("b")).toEqual({ kind: "Int", value: 14 });
    expect(vm.getGlobal("c")).toEqual({ kind: "Double", value: 2.5 });
    expect(vm.getGlobal("d")).toEqual({ kind: "Int", value: 2 });
    expect(vm.getGlobal("e")).toEqual({ kind: "Int", value: 120 });
    expect(vm.getGlobal("z")).toEqual({ kind: "Complex", re: 11, im: -2 });
    expect(vm.getGlobal("mag")).toEqual({ kind: "Double", value: 5 });
    expect(vm.getGlobal("bigFact")).toEqual({ kind: "BigInt", value: 2432902008176640000n });
  });

  it("handles short-circuit && and || without evaluating the skipped branch", () => {
    // If right-hand side executed, (1 / 0) would throw Division by zero
    const { vm } = runQED(`
      let a = false && (1 / 0 == 0);
      let b = true || (1 / 0 == 0);
      let c = true && (2 + 2 == 4);
      let d = false || (3 ~= 3.0000000001);
    `);

    expect(vm.getGlobal("a")).toEqual({ kind: "Boolean", value: false });
    expect(vm.getGlobal("b")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("c")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("d")).toEqual({ kind: "Boolean", value: true });
  });

  it("warns on exact floating-point equality while allowing zero guards and keeping analysis.ok true", () => {
    const warnRes = analyze(`let bad = 0.1 + 0.2 == 0.3;`);
    expect(warnRes.ok).toBe(true);
    expect(warnRes.diagnostics).toHaveLength(1);
    expect(warnRes.diagnostics[0].severity).toBe("warning");
    expect(warnRes.diagnostics[0].message).toMatch(/floating-point/);

    const zeroGuard = analyze(`let x = 1.5; let z = x == 0.0;`);
    expect(zeroGuard.diagnostics).toEqual([]);
  });

  it("supports dynamic tolerance on ~= with 'within' and '±'", () => {
    const { vm } = runQED(`
    let eps: Double = 1e-4;
    let a = 2.0001 ~= 2 within 1e-4;
    let b = 2.0001 ~= 2 ± 1e-4;
    let c = 2.001 ~= 2 within eps;
    let d = 2.00015 ~= 2 within 2 * eps && 10 ~= 11 ± 1;
    let e = (1 + 2i) ~= (1.01 + 2.01i) within 0.02;
    let f = <1.0, 2.0> ~= <1.05, 1.96> ± 0.1;
    let g = <1.0, 0.0; 0.0, 1.0> ~= <1.01, 0.0; 0.0, 0.99> within 0.02;
  `);

    expect(vm.getGlobal("a")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("b")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("c")).toEqual({ kind: "Boolean", value: false });
    expect(vm.getGlobal("d")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("e")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("f")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("g")).toEqual({ kind: "Boolean", value: true });

    // Non-real tolerance rejected at compile time
    expect(analyze(`let bad = 1 ~= 2 within 1i;`).ok).toBe(false);
    expect(analyze(`let bad = 1 ~= 2 ± "0.1";`).ok).toBe(false);

    // Negative tolerance caught cleanly at runtime
    expect(() => runQED(`let x = 1 ~= 1 within -0.1;`)).toThrow(/non-negative/);
  });

  it("supports Unicode math operator aliases including loops, tolerance, and operator overloads", () => {
    const { vm } = runQED(`
      struct Scalar {
        public const v: Double;
        func init(v: Double) { this.v = v; }
        static func ==(a: Scalar, b: Scalar): Boolean => a.v == b.v;
        static func <=(a: Scalar, b: Scalar): Boolean => a.v <= b.v;
        static func ~=(a: Scalar, b: Scalar): Boolean => a.v ≈ b.v;
        static func *(a: Scalar, b: Scalar): Scalar => Scalar(a.v * b.v);
      }

      let a = 3 ≤ 3 && 5 ≥ 4 && 2 ≠ 3;
      let b = 2.0001 ≈ 2.0 ± 1e-3;
      let dot = <1, 2, 3> · <4, 5, 6>;
      let cp = <1, 0, 0> × <0, 1, 0>;
      let s = ({1, 2} ∪ {2, 3}) ∖ {1};
      let interCheck = ({1, 2, 3} ∩ {2, 3, 4}) == {2, 3};
      let mem = 3 ∈ s;

      let loopSum = 0;
      for x ∈ [1 to 4] { loopSum += x; }

      let s1 = Scalar(2.0);
      let s2 = Scalar(3.0);
      let ovCheck = (s1 ≤ s2) && (s1 ≠ s2) && ((s1 · s2) ≈ Scalar(6.0));
    `);

    expect(vm.getGlobal("a")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("b")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("dot")).toEqual({ kind: "Int", value: 32 });
    expect(vm.getGlobal("cp")).toEqual({
      kind: "Vector",
      data: [{ kind: "Int", value: 0 }, { kind: "Int", value: 0 }, { kind: "Int", value: 1 }],
    });
    expect(vm.getGlobal("interCheck")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("mem")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("loopSum")).toEqual({ kind: "Int", value: 10 });
    expect(vm.getGlobal("ovCheck")).toEqual({ kind: "Boolean", value: true });
  });

  it("supports formal mathematical notation (∀, ∈, ∉, ∅, ∧, ∨, →, ⇒, √, ℝ, ℂ, ℤ)", () => {
    const { vm } = runQED(`
      func norm2(x: ℝ, y: ℝ): ℝ ⇒ √(x ** 2 + y ** 2);
      const apply: ((ℝ) → ℝ, ℝ) → ℝ = (f, x) ⇒ f(x);

      let n = norm2(3.0, 4.0);
      let twoRoot = 2√9;
      let cRoot: ℂ = √(-4 + 0i);
      let sq = apply(x ⇒ x ** 2, 5.0);

      let evens: Set<ℤ> = ∅;
      ∀ k ∈ [1 to 6] {
        if k % 2 == 0 ∧ k ∉ evens {
          evens.add(k);
        }
      }
      let check = (4 ∈ evens) ∧ (5 ∉ evens) ∧ (¬false ∨ false);
    `);

    expect(vm.getGlobal("n")).toEqual({ kind: "Double", value: 5 });
    expect(vm.getGlobal("twoRoot")).toEqual({ kind: "Double", value: 6 });
    expect(vm.getGlobal("cRoot")).toEqual({ kind: "Complex", re: 0, im: 2 });
    expect(vm.getGlobal("sq")).toEqual({ kind: "Double", value: 25 });
    expect(vm.getGlobal("check")).toEqual({ kind: "Boolean", value: true });
  });

  it("supports io.println, string properties, reassignment, and disassembly", () => {
    const { output, proto } = runQED(`
      import "io";
      let x = 10;
      x = x + 32;
      println("answer = " + x.toString);
      println("  hello  ".trim.upper);
    `);

    expect(output).toEqual(["answer = 42\n", "HELLO\n"]);

    const asm = disassembleChunk(proto.chunk, proto.name);
    expect(asm).toContain("IMPORT_BUILTIN");
    expect(asm).toContain("DEFINE_GLOBAL");
    expect(asm).toContain("CALL");
  });

  it("reports runtime errors with exact source line and column diagnostics", () => {
    const analysis = analyze("let x = 1;\nlet y = 10 / 0;");
    expect(analysis.diagnostics).toEqual([]);
    const proto = new Compiler().compileProgram(analysis.ast);
    const vm = new VM();

    try {
      vm.run(proto);
      expect.unreachable("Expected RuntimeError");
    } catch (err) {
      expect(err).toBeInstanceOf(RuntimeError);
      const diag = (err as RuntimeError).toDiagnostic("main.qed");
      expect(diag).toMatchObject({
        phase: "runtime",
        severity: "error",
        file: "main.qed",
        line: 2,
        column: 12,
      });
    }
  });
});

describe("VM & Compiler - Scopes, Blocks & Control Flow", () => {
  it("handles lexical block scopes, variable shadowing, and blocks inside expressions", () => {
    const { vm } = runQED(`
      let x = 10;
      let res = 100 + {
        let x = 3;
        let y = {
          let x = 7;
          x * 2
        };
        x + y
      };
      let after = x;
    `);

    expect(vm.getGlobal("res")).toEqual({ kind: "Int", value: 117 }); // 100 + (3 + 14)
    expect(vm.getGlobal("after")).toEqual({ kind: "Int", value: 10 });
  });

  it("evaluates if / else if / else, one-armed if, and ternary expressions", () => {
    const { vm } = runQED(`
      let n = -5;
      let sign = if n > 0 { 1 } else if n < 0 { -1 } else => 0;
      let absVal = n < 0 ? -n : n;
      let touched = 0;
      if sign < 0 { touched = 42; }
    `);

    expect(vm.getGlobal("sign")).toEqual({ kind: "Int", value: -1 });
    expect(vm.getGlobal("absVal")).toEqual({ kind: "Int", value: 5 });
    expect(vm.getGlobal("touched")).toEqual({ kind: "Int", value: 42 });
  });

  it("executes while loops with continue, bare break, break <value>, and nested loops", () => {
    const { vm } = runQED(`
      // Sum odd numbers below 10 using continue
      let i = 0;
      let oddSum = 0;
      while i < 10 {
        i = i + 1;
        if i % 2 == 0 { continue; }
        oddSum = oddSum + i;
      }

      // Value-returning loop hitting break <value>
      let k = 1;
      let found: Int? = while k <= 20 {
        if k * k > 50 { break k; }
        k = k + 1;
      };

      // Value-returning loop finishing naturally -> None
      let m = 1;
      let missing: Int? = while m < 3 {
        if m == 99 { break m; }
        m = m + 1;
      };

      // Nested loops with inner bare break
      let outer = 0;
      let count = 0;
      while outer < 3 {
        let inner = 0;
        while inner < 5 {
          if inner == 2 { break; }
          count = count + 1;
          inner = inner + 1;
        }
        outer = outer + 1;
      }
    `);

    expect(vm.getGlobal("oddSum")).toEqual({ kind: "Int", value: 25 });
    expect(vm.getGlobal("found")).toEqual({ kind: "Int", value: 8 });
    expect(vm.getGlobal("missing")).toEqual({ kind: "None" });
    expect(vm.getGlobal("count")).toEqual({ kind: "Int", value: 6 });
  });


  it("captures a fresh loop variable per iteration while preserving shared state within the same iteration", () => {
    const { vm } = runQED(`
      // 1. Basis functions x -> x^k built in a for loop
      let basis: List<(Double) -> Double> = [];
      for k in [1 to 4] {
        basis.push(x => x ** k);
      }
      let evals = basis.map(f => f(2.0)); // [2, 4, 8, 16]

      // 2. While loop with local capture, nested closure, and continue
      let nested: List<() -> () -> Int> = [];
      let i = 0;
      while i < 4 {
        i += 1;
        if i == 2 { continue; }
        let snap = i * 10;
        nested.push(() => () => snap);
      }
      let nestedVals = nested.map(outer => outer()()); // [10, 30, 40]

      // 3. Two closures in the same iteration still share their mutable local
      let pairs: List<(() -> Void, () -> Int)> = [];
      for base in [10, 100] {
        let count = base;
        pairs.push((() => { count += 1; }, () => count));
      }
      pairs[0].0();
      pairs[0].0();
      pairs[1].0();
      let p0 = pairs[0].1(); // 12
      let p1 = pairs[1].1(); // 101
    `);

    expect(vm.getGlobal("evals")).toEqual({
      kind: "List",
      elemKind: "Double",
      elements: [2, 4, 8, 16].map((v) => ({ kind: "Double", value: v })),
    });
    expect(vm.getGlobal("nestedVals")).toEqual({
      kind: "List",
      elemKind: "Int",
      elements: [10, 30, 40].map((v) => ({ kind: "Int", value: v })),
    });
    expect(vm.getGlobal("p0")).toEqual({ kind: "Int", value: 12 });
    expect(vm.getGlobal("p1")).toEqual({ kind: "Int", value: 101 });
  });

  it("streams for-loop ranges lazily without materializing huge lists", () => {
    const { vm, proto } = runQED(`
      // 100M Int range and 1T BigInt range break early in O(1) memory
      let firstBig: Int? = for i in [0 until 100000000] {
        if i * i > 50 { break i; }
      };

      let bigHit: BigInt? = for n in [0 until 1000000000000 by 1000000000] {
        if n > 2500000000 { break n; }
      };

      // Drift-free decimal and tiny scientific step ranges
      let decSteps = 0;
      let decLast = 0.0;
      for x in [0.0 to 1.0 by 0.1] {
        decSteps += 1;
        decLast = x;
      }

      let tinySteps = 0;
      for x in [0.0 to 1e-13 by 1e-14] {
        tinySteps += 1;
      }

      // Descending range with continue & closure capture
      let fns: List<() -> Int> = [];
      for k in [5 to 1 by -2] {
        if k == 3 { continue; }
        fns.push(() => k);
      }
      let captured = fns.map(f => f());
    `);

    expect(vm.getGlobal("firstBig")).toEqual({ kind: "Int", value: 8 });
    expect(vm.getGlobal("bigHit")).toEqual({ kind: "BigInt", value: 3000000000n });
    expect(vm.getGlobal("decSteps")).toEqual({ kind: "Int", value: 11 });
    expect(vm.getGlobal("decLast")).toEqual({ kind: "Double", value: 1.0 });
    expect(vm.getGlobal("tinySteps")).toEqual({ kind: "Int", value: 11 });
    expect(vm.getGlobal("captured")).toEqual({
      kind: "List",
      elemKind: "Int",
      elements: [{ kind: "Int", value: 5 }, { kind: "Int", value: 1 }],
    });

    const asm = disassembleChunk(proto.chunk, proto.name);
    expect(asm).toContain("ITER_RANGE");
    expect(asm).not.toContain("BUILD_RANGE");
  });

  it("evaluates match expressions with multi-patterns, signed literals, optionals, and side effects", () => {
    const { vm } = runQED(`
      let code = 2;
      let label = match code {
        -1 => "neg",
        0 => "zero",
        1 | 2 => "small",
        _ => "other",
      };

      // Subject is evaluated exactly once
      let ticks = 0;
      let once = match { ticks = ticks + 1; ticks } {
        0 => "no",
        1 => "yes",
        _ => "many",
      };

      // Optional matching
      let opt: Int? = None;
      let optVal = match opt {
        None => 99,
        1 => 1,
        _ => 0,
      };

      // Non-exhaustive side-effecting match
      let hit = 0;
      match 5 {
        1 => { hit = 1; },
        2 => { hit = 2; },
      }
    `);

    expect(vm.getGlobal("label")).toEqual({ kind: "String", value: "small" });
    expect(vm.getGlobal("ticks")).toEqual({ kind: "Int", value: 1 });
    expect(vm.getGlobal("once")).toEqual({ kind: "String", value: "yes" });
    expect(vm.getGlobal("optVal")).toEqual({ kind: "Int", value: 99 });
    expect(vm.getGlobal("hit")).toEqual({ kind: "Int", value: 0 });
  });
});

describe("VM & Compiler - Functions, Recursion, Closures", () => {
  it("runs block & expression functions, recursion, mutual recursion, and parameterless functions", () => {
    const { vm } = runQED(`
      // Forward call + mutual recursion
      let even6 = isEven(6);
      let odd6 = isOdd(6);
      func isEven(n: Int): Boolean => n == 0 ? true : isOdd(n - 1);
      func isOdd(n: Int): Boolean => n == 0 ? false : isEven(n - 1);

      // Recursive Fibonacci
      func fib(n: Int): Int {
        if n <= 1 { return n; }
        return fib(n - 1) + fib(n - 2);
      }
      let f10 = fib(10);

      // Parameterless auto-invoked function
      let counter = 0;
      func nextTick: Int {
        counter = counter + 1;
        return counter;
      }
      let t1 = nextTick;
      let t2 = nextTick;
    `);

    expect(vm.getGlobal("even6")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("odd6")).toEqual({ kind: "Boolean", value: false });
    expect(vm.getGlobal("f10")).toEqual({ kind: "Int", value: 55 });
    expect(vm.getGlobal("t1")).toEqual({ kind: "Int", value: 1 });
    expect(vm.getGlobal("t2")).toEqual({ kind: "Int", value: 2 });
  });

  it("supports first-class functions, closures, mutable captured state, and nested upvalues", () => {
    const { vm } = runQED(`
      func add(a: Int, b: Int): Int => a + b;
      func apply(f: (Int, Int) -> Int, x: Int, y: Int): Int => f(x, y);
      let fnRef: (Int, Int) -> Int = add;
      let applied = apply(fnRef, 20, 22);

      // Closure escaping its parent frame with mutable captured state
      func makeCounter(start: Int): () -> Int {
        let count = start;
        func inc(): Int {
          count = count + 1;
          return count;
        }
        return inc;
      }

      let c1 = makeCounter(10);
      let c2 = makeCounter(100);
      let a = c1();
      let b = c1();
      let c = c2();

      // Multi-level closure (grandchild capturing grandparent & parent) + shadowing
      let x = 1;
      let nested: Int = {
        let x = "shadowed";
        func makeAdder(base: Int): (Int) -> Int {
          func addAll(n: Int): Int => base + n + x.length;
          return addAll;
        }
        let fn = makeAdder(10);
        fn(5)
      };
    `);

    expect(vm.getGlobal("applied")).toEqual({ kind: "Int", value: 42 });
    expect(vm.getGlobal("a")).toEqual({ kind: "Int", value: 11 });
    expect(vm.getGlobal("b")).toEqual({ kind: "Int", value: 12 });
    expect(vm.getGlobal("c")).toEqual({ kind: "Int", value: 101 });
    expect(vm.getGlobal("nested")).toEqual({ kind: "Int", value: 23 }); // 10 + 5 + 8
  });

  it("handles early returns inside nested expressions and numeric parameter/return widening", () => {
    const { vm } = runQED(`
      func earlyInExpr(x: Int): Int {
        let v = 100 + (if x < 0 { return -99; } else { x });
        return v;
      }

      func toDouble(x: Double): Double => x;
      let rNeg = earlyInExpr(-3);
      let rPos = earlyInExpr(7);
      let widened = toDouble(5);
    `);

    expect(vm.getGlobal("rNeg")).toEqual({ kind: "Int", value: -99 });
    expect(vm.getGlobal("rPos")).toEqual({ kind: "Int", value: 107 });
    expect(vm.getGlobal("widened")).toEqual({ kind: "Double", value: 5 });
  });

  it("catches infinite recursion with a clean RuntimeError", () => {
    const analysis = analyze("func boom(n: Int): Int => boom(n + 1);\nlet x = boom(0);");
    expect(analysis.diagnostics).toEqual([]);
    const proto = new Compiler().compileProgram(analysis.ast);
    const vm = new VM({ maxCallDepth: 64 });

    expect(() => vm.run(proto)).toThrow(/Stack overflow/);
  });
});

describe("VM & Compiler - inout Parameters", () => {
  it("executes copy-in/copy-out on locals, globals, struct fields, collections, Matrix rows, forwarding, and lambdas", () => {
    const { vm } = runQED(`
      struct Pair {
        public let a: Double;
        public let b: Double;
        func init(a: Double, b: Double) { this.a = a; this.b = b; }
        mutating func scale(k: Double): Void { this.a *= k; this.b *= k; }
      }

      func swap(inout x: Double, inout y: Double): Void {
        let tmp = x;
        x = y;
        y = tmp;
      }

      // Forwarding inout + returning a value + early return
      func clampAndRecord(inout v: Double, lo: Double, hi: Double): Boolean {
        if v < lo { v = lo; return true; }
        if v > hi { v = hi; return true; }
        return false;
      }

      func scalePair(inout p: Pair, k: Double): Double {
        p.scale(k);
        swap(inout p.a, inout p.b);
        return p.a + p.b;
      }

      // Globals
      let gx = 3.0;
      let gy = 7.0;
      swap(inout gx, inout gy);

      // Struct fields & mutating methods inside inout callee
      let pair = Pair(2.0, 5.0);
      let pairSum = scalePair(inout pair, 3.0); // (6, 15) -> swapped to (15, 6), sum = 21

      // Matrix row swap & in-place row scaling
      let M = <1.0, 2.0; 3.0, 4.0>;
      func swapRows(inout r1: Vector<Double>, inout r2: Vector<Double>): Void {
        let tmp = r1;
        r1 = r2;
        r2 = tmp;
      }
      swapRows(inout M[0], inout M[1]);
      let m00 = M[0, 0];
      let m10 = M[1, 0];

      // Index expression evaluated exactly once
      let idxCalls = 0;
      func pickIdx(): Int { idxCalls++; return 1; }
      let nums = [10.0, 20.0, 30.0];
      let clamped = clampAndRecord(inout nums[pickIdx()], 0.0, 15.0);
      let num1 = nums[1];

      // First-class function & lambda with inout
      let fn: (inout Double, inout Double) -> Void = swap;
      let lx = 1.0;
      let ly = 9.0;
      fn(inout lx, inout ly);
      let bump: (inout Double) -> Void = (inout v) => { v += 0.5; };
      bump(inout lx);
    `);

    expect(vm.getGlobal("gx")).toEqual({ kind: "Double", value: 7 });
    expect(vm.getGlobal("gy")).toEqual({ kind: "Double", value: 3 });
    expect(vm.getGlobal("pairSum")).toEqual({ kind: "Double", value: 21 });
    expect(vm.getGlobal("pair")).toMatchObject({
      kind: "Instance",
      fields: new Map([
        ["a", { kind: "Double", value: 15 }],
        ["b", { kind: "Double", value: 6 }],
      ]),
    });
    expect(vm.getGlobal("m00")).toEqual({ kind: "Double", value: 3 });
    expect(vm.getGlobal("m10")).toEqual({ kind: "Double", value: 1 });
    expect(vm.getGlobal("idxCalls")).toEqual({ kind: "Int", value: 1 });
    expect(vm.getGlobal("clamped")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("num1")).toEqual({ kind: "Double", value: 15 });
    expect(vm.getGlobal("lx")).toEqual({ kind: "Double", value: 9.5 });
    expect(vm.getGlobal("ly")).toEqual({ kind: "Double", value: 1 });
  });

  it("does not write back partial inout mutations when the callee throws an exception", () => {
    const { vm } = runQED(`
      func riskyUpdate(inout x: Int): Void throws ValueError {
        x = 999;
        throw ValueError("abort");
      }

      let val = 42;
      let caught = try {
        riskyUpdate(inout val);
        false
      } catch {
        _: ValueError => true
      };
    `);

    expect(vm.getGlobal("caught")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("val")).toEqual({ kind: "Int", value: 42 });
  });
});

describe("VM & Compiler - Operator Overloading", () => {
  it("executes Rational arithmetic, implicit mul, unary -, auto !=, ~= within, throwing /, and compound assign", () => {
    const { vm } = runQED(`
      import "math";

      struct Rational {
        public private(set) let num: Int;
        public private(set) let den: Int;

        private mutating func normalize(): Void {
          if this.den < 0 { this.num = -this.num; this.den = -this.den; }
          let g = gcd(this.num, this.den);
          if g > 1 { this.num = this.num div g; this.den = this.den div g; }
        }

        func init(n: Int, d: Int) {
          this.num = n;
          this.den = d == 0 ? 1 : d;
          this.normalize();
        }

        func toDouble: Double => this.num / this.den;

        static func +(a: Rational, b: Rational): Rational =>
          Rational(a.num * b.den + b.num * a.den, a.den * b.den);
        static func -(a: Rational, b: Rational): Rational =>
          Rational(a.num * b.den - b.num * a.den, a.den * b.den);
        static func -(r: Rational): Rational => Rational(-r.num, r.den);
        static func *(a: Rational, b: Rational): Rational => Rational(a.num * b.num, a.den * b.den);
        static func *(k: Int, r: Rational): Rational => Rational(k * r.num, r.den);
        static func *(r: Rational, k: Int): Rational => Rational(r.num * k, r.den);
        static func /(a: Rational, b: Rational): Rational throws MathError {
          if b.num == 0 { throw MathError("Rational division by zero"); }
          return Rational(a.num * b.den, a.den * b.num);
        }
        static func ==(a: Rational, b: Rational): Boolean => a.num * b.den == b.num * a.den;
        static func <(a: Rational, b: Rational): Boolean => a.num * b.den < b.num * a.den;
        static func ~=(a: Rational, b: Rational): Boolean => a.toDouble ~= b.toDouble;
        static func ~=(a: Rational, b: Rational, tol: Double): Boolean =>
          a.toDouble ~= b.toDouble within tol;
      }

      struct Holder {
        public let r: Rational;
        func init(r: Rational) { this.r = r; }
      }

      const half = Rational(1, 2);
      const third = Rational(1, 3);
      let expr = -half + 2third;                  // -1/2 + 2/3 = 1/6
      let eqCheck = expr == Rational(1, 6);
      let neqCheck = half != third;               // auto-negated custom ==
      let ltCheck = third < half;
      let tolYes = Rational(1, 3) ~= Rational(333, 1000) within 1e-3;
      let tolNo = Rational(1, 3) ~= Rational(333, 1000) within 1e-5;

      // Compound assign on local, struct field, and indexed list element
      let acc = half;
      acc += third;                               // 5/6
      let h = Holder(half);
      h.r *= 3;                                   // 3/2
      let list = [half, third];
      list[0] += third;                           // 5/6

      // Throwing operator caught with try / catch
      let divCaught = try {
        half / Rational(0, 1);
        false
      } catch {
        _: MathError => true
      };

      let accNum = acc.num;
      let accDen = acc.den;
      let hrNum = h.r.num;
      let list0Num = list[0].num;
    `);

    expect(vm.getGlobal("eqCheck")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("neqCheck")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("ltCheck")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("tolYes")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("tolNo")).toEqual({ kind: "Boolean", value: false });
    expect(vm.getGlobal("accNum")).toEqual({ kind: "Int", value: 5 });
    expect(vm.getGlobal("accDen")).toEqual({ kind: "Int", value: 6 });
    expect(vm.getGlobal("hrNum")).toEqual({ kind: "Int", value: 3 });
    expect(vm.getGlobal("list0Num")).toEqual({ kind: "Int", value: 5 });
    expect(vm.getGlobal("divCaught")).toEqual({ kind: "Boolean", value: true });
  });

  it("supports Dual numbers for exact forward-mode automatic differentiation and symbolic enum operators", () => {
    const { vm } = runQED(`
      struct Dual {
        public const val: Double;
        public const der: Double;

        func init(val: Double, der: Double) { this.val = val; this.der = der; }

        static func +(a: Dual, b: Dual): Dual => Dual(a.val + b.val, a.der + b.der);
        static func +(a: Dual, c: Double): Dual => Dual(a.val + c, a.der);
        static func -(a: Dual, b: Dual): Dual => Dual(a.val - b.val, a.der - b.der);
        static func *(c: Double, d: Dual): Dual => Dual(c * d.val, c * d.der);
        static func *(a: Dual, b: Dual): Dual => Dual(a.val * b.val, a.der * b.val + a.val * b.der);
        static func **(d: Dual, n: Int): Dual =>
          Dual(d.val ** n, n * (d.val ** (n - 1)) * d.der);
      }

      // f(x) = x^3 + 2x^2 - 5x + 1 at x = 3 -> f(3) = 31, f'(3) = 34
      const x = Dual(3.0, 1.0);
      const res = x ** 3 + 2.0 * x ** 2 - 5.0 * x + 1.0;
      let fVal = res.val;
      let fDer = res.der;

      // Symbolic enum Expr built naturally with overloaded +, *, unary -
      enum Expr {
        Lit { value: Double },
        Var { name: String },
        Neg { inner: Expr },
        Bin { op: String, left: Expr, right: Expr },

        static func +(a: Expr, b: Expr): Expr => Expr.Bin { op: "+", left: a, right: b };
        static func +(a: Expr, k: Double): Expr => Expr.Bin { op: "+", left: a, right: Expr.Lit { value: k } };
        static func *(k: Double, a: Expr): Expr => Expr.Bin { op: "*", left: Expr.Lit { value: k }, right: a };
        static func -(a: Expr): Expr => Expr.Neg { inner: a };
      }

      func eval(e: Expr, xv: Double): Double => match e {
        Expr.Lit { value } => value,
        Expr.Var {} => xv,
        Expr.Neg { inner } => -eval(inner, xv),
        Expr.Bin { op: "+", left, right } => eval(left, xv) + eval(right, xv),
        Expr.Bin { op: "*", left, right } => eval(left, xv) * eval(right, xv),
        Expr.Bin {} => 0.0,
      };

      const symX = Expr.Var { name: "x" };
      const symExpr = -(2.0 * symX + 1); // Int 1 widens to Double
      let symVal = eval(symExpr, 4.0);   // -(2*4 + 1) = -9
    `);

    expect(vm.getGlobal("fVal")).toEqual({ kind: "Double", value: 31 });
    expect(vm.getGlobal("fDer")).toEqual({ kind: "Double", value: 34 });
    expect(vm.getGlobal("symVal")).toEqual({ kind: "Double", value: -9 });
  });
});

describe("VM & Compiler - Linear Algebra, Collections, For & Stdlib", () => {
  it("executes Vector & Matrix algebra, cross product, transpose, det, inv, and powers", () => {
    const { vm } = runQED(`
      import "linalg";

      let u = <1, 2, 3>;
      let v = <4, 5, 6>;
      let dot = u * v;                       // 32
      let cp = <1, 0, 0> cross <0, 1, 0>;    // <0, 0, 1>
      let norm = <3, 4>.norm;                // 5.0
      let unit = <3, 4>.unit;                // <0.6, 0.8>

      let m = <1, 2; 3, 4>;
      let det = m.det;                       // -2
      let tr = m.trace;                      // 5
      let mt = m.T;                          // <1, 3; 2, 4>
      let m2 = m ** 2;                       // <7, 10; 15, 22>
      let checkInv = (m * m.inv) ~= identity(2);
      let mv = m * <1, 2>;                   // <5, 11>
      m[0, 1] = 10;
      let cell = m[0, 1];
    `);

    expect(vm.getGlobal("dot")).toEqual({ kind: "Int", value: 32 });
    expect(vm.getGlobal("cp")).toEqual({
      kind: "Vector",
      data: [{ kind: "Int", value: 0 }, { kind: "Int", value: 0 }, { kind: "Int", value: 1 }],
    });
    expect(vm.getGlobal("norm")).toEqual({ kind: "Double", value: 5 });
    expect(vm.getGlobal("unit")).toEqual({
      kind: "Vector",
      data: [{ kind: "Double", value: 0.6 }, { kind: "Double", value: 0.8 }],
    });
    expect(vm.getGlobal("det")).toEqual({ kind: "Int", value: -2 });
    expect(vm.getGlobal("tr")).toEqual({ kind: "Int", value: 5 });
    expect(vm.getGlobal("mt")).toEqual({
      kind: "Matrix",
      rows: 2,
      cols: 2,
      data: [
        { kind: "Int", value: 1 }, { kind: "Int", value: 3 },
        { kind: "Int", value: 2 }, { kind: "Int", value: 4 },
      ],
    });
    expect(vm.getGlobal("m2")).toEqual({
      kind: "Matrix",
      rows: 2,
      cols: 2,
      data: [
        { kind: "Double", value: 7 }, { kind: "Double", value: 10 },
        { kind: "Double", value: 15 }, { kind: "Double", value: 22 },
      ],
    });
    expect(vm.getGlobal("checkInv")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("mv")).toEqual({
      kind: "Vector",
      data: [{ kind: "Int", value: 5 }, { kind: "Int", value: 11 }],
    });
    expect(vm.getGlobal("cell")).toEqual({ kind: "Int", value: 10 });
  });

  it("executes Lists, ranges, Sets, Maps, Deques, Heaps, indexing, slicing, and Optionals", () => {
    const { vm } = runQED(`
      let r1 = [1 to 5];
      let r2 = [0 until 10 by 2];
      let sliced = r1[1:4];
      r1.push(6);
      let popped = r1.pop().unwrap();

      let s1: Set<Int> = {};
      s1.add(1);
      s1.add(2);
      let s2 = (s1 union {2, 3}) \\ {1};
      let has3 = 3 in s2;

      let m: Map<String, Int> = {};
      m["a"] = 10;
      m.set("b", 20);
      let missing = m.get("z").unwrapOr(-1);
      let gotA = m["a"];

      let d = Deque([2, 3]);
      d.pushFront(1);
      d.pushBack(4);
      let dFirst = d.popFront().unwrap();
      let dLast = d.popBack().unwrap();

      let h = Heap([5, 1, 4, 2, 3]);
      h.push(0);
      let minVal = h.pop().unwrap();
      let sorted = h.toList();

      let parts = "a,b,c".split(",");
      let sub = "hello"[1:4];
    `);

    expect(vm.getGlobal("r2")).toEqual({
      kind: "List",
      elements: [0, 2, 4, 6, 8].map((n) => ({ kind: "Int", value: n })),
    });
    expect(vm.getGlobal("sliced")).toEqual({
      kind: "List",
      elements: [2, 3, 4].map((n) => ({ kind: "Int", value: n })),
    });
    expect(vm.getGlobal("popped")).toEqual({ kind: "Int", value: 6 });
    expect(vm.getGlobal("has3")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("missing")).toEqual({ kind: "Int", value: -1 });
    expect(vm.getGlobal("gotA")).toEqual({ kind: "Int", value: 10 });
    expect(vm.getGlobal("dFirst")).toEqual({ kind: "Int", value: 1 });
    expect(vm.getGlobal("dLast")).toEqual({ kind: "Int", value: 4 });
    expect(vm.getGlobal("minVal")).toEqual({ kind: "Int", value: 0 });
    expect(vm.getGlobal("sorted")).toEqual({
      kind: "List",
      elemKind: "Int",
      elements: [1, 2, 3, 4, 5].map((n) => ({ kind: "Int", value: n })),
    });
    expect(vm.getGlobal("parts")).toEqual({
      kind: "List",
      elements: ["a", "b", "c"].map((s) => ({ kind: "String", value: s })),
    });
    expect(vm.getGlobal("sub")).toEqual({ kind: "String", value: "ell" });
  });

  it("enforces value semantics across collections, vectors, matrices, nesting, and calls", () => {
    const { vm, output } = runQED(`
    import "io";

    const a: List<Int> = [1 to 5];
    let b = a;
    b.push(10);
    println(a);
    println(b);

    // Vectors & Matrices
    let v1 = <1, 2>;
    let v2 = v1;
    v2[0] = 99;

    let M1 = <1, 2; 3, 4>;
    let M2 = M1;
    M2[0, 0] = 99;

    // Nested containers: independent copies + in-place subscript mutation
    let row = [1, 2];
    let grid = [row, row];
    grid[0].push(3);
    grid[1][0] = 42;
    let extracted = grid[0];
    extracted.push(999);

    // Pass-by-value into functions
    func mutateLocal(xs: List<Int>): Void {
      let copy = xs;
      copy.push(777);
    }
    mutateLocal(row);

    // Return-by-value from struct methods
    struct Box {
      let items: List<Int> = [10, 20];
      func getItems(): List<Int> => this.items;
    }
    let box = Box();
    let copy = box.getItems();
    copy.push(30);
    let boxLen = box.items.length;
  `);

    expect(output.join("")).toBe("[1, 2, 3, 4, 5]\n[1, 2, 3, 4, 5, 10]\n");
    expect(vm.getGlobal("v1")).toMatchObject({ kind: "Vector", data: [{ kind: "Int", value: 1 }, { kind: "Int", value: 2 }] });
    expect(vm.getGlobal("M1")).toMatchObject({ kind: "Matrix", data: [{ kind: "Int", value: 1 }, { kind: "Int", value: 2 }, { kind: "Int", value: 3 }, { kind: "Int", value: 4 }] });
    expect(vm.getGlobal("row")).toMatchObject({ kind: "List", elements: [{ kind: "Int", value: 1 }, { kind: "Int", value: 2 }] });
    expect(vm.getGlobal("grid")).toMatchObject({
      kind: "List",
      elements: [
        { kind: "List", elements: [{ kind: "Int", value: 1 }, { kind: "Int", value: 2 }, { kind: "Int", value: 3 }] },
        { kind: "List", elements: [{ kind: "Int", value: 42 }, { kind: "Int", value: 2 }] },
      ],
    });
    expect(vm.getGlobal("boxLen")).toEqual({ kind: "Int", value: 2 });
  });

  it("supports no-newline print, .toString on all types, and implicit string printing", () => {
    const { output, vm } = runQED(`
    import "io";
    struct Box { let v = 7; }

    let xs = [1, 2, 3];
    let m = <1, 2; 3, 4>;
    let b = Box();

    let sList = xs.toString;
    let sMat = m.toString;
    let sObj = b.toString;

    print("a");
    print(42);
    println(xs);
    println(m);
  `);

    expect(vm.getGlobal("sList")).toEqual({ kind: "String", value: "[1, 2, 3]" });
    expect(vm.getGlobal("sMat")).toEqual({ kind: "String", value: "<1, 2; 3, 4>" });
    expect(vm.getGlobal("sObj")).toEqual({ kind: "String", value: "Box { v: 7 }" });
    expect(output.join("")).toBe("a42[1, 2, 3]\n<1, 2; 3, 4>\n");
  });

  it("executes for loops (with break <value>, continue, matrix rows) and math module", () => {
    const { vm } = runQED(`
      import "math";

      let total = 0;
      for x in [1 to 10] {
        if x % 2 == 0 { continue; }
        total = total + x;
      }

      let found: Int? = for n in [1 to 20] {
        if n * n > 30 { break n; }
      };

      let rowSum = 0;
      for row in <1, 2; 3, 4> {
        rowSum = rowSum + row.sum;
      }

      let trig = sin(π / 2) + cos(0);
      let g = gcd(48, 18);
      let l = lcm(4, 6);
    `);

    expect(vm.getGlobal("total")).toEqual({ kind: "Int", value: 25 });
    expect(vm.getGlobal("found")).toEqual({ kind: "Int", value: 6 });
    expect(vm.getGlobal("rowSum")).toEqual({ kind: "Int", value: 10 });
    expect(vm.getGlobal("trig")).toEqual({ kind: "Double", value: 2 });
    expect(vm.getGlobal("g")).toEqual({ kind: "Int", value: 6 });
    expect(vm.getGlobal("l")).toEqual({ kind: "Int", value: 12 });
  });
});

describe("VM & Compiler - Structs, Value Semantics, Traits & Multi-File Imports", () => {
  it("enforces struct value semantics, structural equality, mutating func, uninitialized fields, and with {}", () => {
    const { vm } = runQED(`
      struct Point {
        public const id: Int;
        public let x: Double;
        public let y: Double;
        public let tag: String?;

        func init(id: Int, x: Double, y: Double) {
          this.id = id;
          this.x = x;
          this.y = y;
        }

        func norm: Double => (this.x ** 2 + this.y ** 2).sqrt;

        mutating func translate(dx: Double, dy: Double): Void {
          this.x += dx;
          this.y += dy;
        }
      }

      const p1 = Point(1, 3.0, 4.0);
      let p2 = p1;                  // independent value copy
      p2.translate(7.0, -4.0);      // mutates p2 only

      const p3 = p1 with { id: 2, x: 6.0 };
      let eqSame = p1 == Point(1, 3.0, 4.0);
      let eqDiff = p1 == p2;

      // Structs work as structural Map/Set keys
      let labels: Map<Point, String> = {};
      labels[p1] = "origin-34";
      let found = labels.get(Point(1, 3.0, 4.0)).unwrapOr("missing");

      let p1x = p1.x;
      let p2x = p2.x;
      let p3id = p3.id;
      let p3x = p3.x;
      let p3y = p3.y;
      let tagNone = p1.tag.isNone;
      let norm1 = p1.norm;
    `);

    expect(vm.getGlobal("p1x")).toEqual({ kind: "Double", value: 3 });
    expect(vm.getGlobal("p2x")).toEqual({ kind: "Double", value: 10 });
    expect(vm.getGlobal("p3id")).toEqual({ kind: "Int", value: 2 });
    expect(vm.getGlobal("p3x")).toEqual({ kind: "Double", value: 6 });
    expect(vm.getGlobal("p3y")).toEqual({ kind: "Double", value: 4 });
    expect(vm.getGlobal("tagNone")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("norm1")).toEqual({ kind: "Double", value: 5 });
    expect(vm.getGlobal("eqSame")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("eqDiff")).toEqual({ kind: "Boolean", value: false });
    expect(vm.getGlobal("found")).toEqual({ kind: "String", value: "origin-34" });
  });

  it("supports static constants/methods, private init factories, trait dispatch (field & method), and bound snapshots", () => {
    const { vm } = runQED(`
      trait Named { func name: String; }
      trait Shape : Named {
        func area: Double;
        func describe(): String;
      }

      struct Square : Shape {
        public const name: String;          // satisfies trait Named.name via field!
        public private(set) let side: Double;
        public static const unit: Square = Square("unit", 1.0);

        private func init(name: String, side: Double) {
          this.name = name;
          this.side = side;
        }

        public static func create(side: Double): Square => Square("Square", side);
        func area: Double => this.side ** 2;
        func describe(): String => this.name + ":" + this.area;
      }

      struct Dot : Shape {
        func name: String => "Dot";         // satisfies trait Named.name via parameterless func!
        func area: Double => 0.0;
        func describe(): String => "Dot:0";
      }

      let sq = Square.create(5.0);
      let shapes: List<Shape> = [Square.unit, sq, Dot()];
      let totalArea = 0.0;
      let names = "";
      for s in shapes {
        totalArea += s.area;
        names = names + s.name + "|";
      }

      // Bound non-mutating method captures a snapshot of the struct value
      let snapDesc: () -> String = sq.describe;
      let d1 = snapDesc();
    `);

    expect(vm.getGlobal("totalArea")).toEqual({ kind: "Double", value: 26 });
    expect(vm.getGlobal("names")).toEqual({ kind: "String", value: "unit|Square|Dot|" });
    expect(vm.getGlobal("d1")).toEqual({ kind: "String", value: "Square:25" });
  });

  it("executes multi-file diamond imports with shared state and cross-file traits", () => {
    const { vm } = runQEDWithModules(
      `
        import "a";
        import "b";

        struct Cylinder : HasArea {
          public const r: Double;
          public const h: Double;
          func init(r: Double, h: Double) { this.r = r; this.h = h; }
          func area: Double => circleArea(this.r);
          func volume: Double => this.area * this.h;
        }

        let cyl = Cylinder(2.0, 5.0);
        let vol = cyl.volume;
        let asTrait: HasArea = cyl;
        let tArea = asTrait.area;
        let combined = fromA() + fromB();
      `,
      {
        base: `
          import "math";
          let initRuns = 0;
          initRuns = initRuns + 1;
          trait HasArea { func area: Double; }
          func circleArea(r: Double): Double => π * r ** 2;
        `,
        a: `import "base"; func fromA(): Int => initRuns * 10;`,
        b: `import "base"; func fromB(): Int => initRuns;`,
      }
    );

    expect(vm.getGlobal("combined")).toEqual({ kind: "Int", value: 11 });
    expect(vm.getGlobal("vol")).toEqual({ kind: "Double", value: Math.PI * 20 });
    expect(vm.getGlobal("tArea")).toEqual({ kind: "Double", value: Math.PI * 4 });
  });
});

describe("VM & Compiler - Tagged Enums", () => {
  it("evaluates unit & named-field variants, omitted optionals, recursive trees, structural equality, Map keys, and traits", () => {
    const { vm } = runQED(`
      trait Named { func label: String; }

      enum Direction : Named {
        North,
        South,
        East,
        West,

        public static const start: Direction = Direction.North;
        public static func opposite(d: Direction): Direction => match d {
          Direction.North => Direction.South,
          Direction.South => Direction.North,
          Direction.East => Direction.West,
          Direction.West => Direction.East,
        };

        func label: String => match this {
          Direction.North => "N",
          Direction.South => "S",
          Direction.East => "E",
          Direction.West => "W",
        };
      }

      enum Expr {
        Zero,
        Lit { value: Double, tag: String? },
        Binary { op: String, left: Expr, right: Expr },

        public static const one: Expr = Expr.Lit { value: 1 };
        func isZero: Boolean => this == Expr.Zero;
      }

      let d = Direction.start;
      let opp = Direction.opposite(d);
      let asNamed: Named = opp;
      let oppLabel = asNamed.label;

      // Enum values work as structural Map/Set keys
      let weights: Map<Direction, Int> = {};
      weights[Direction.North] = 10;
      weights[Direction.South] = 20;
      let wSouth = weights[opp];

      // Payload variants, omitted optional defaulting to None, and recursive trees
      let lit1 = Expr.Lit { value: 2 };
      let lit2 = Expr.Lit { value: 2.0, tag: None };
      let eqLit = lit1 == lit2;

      let tree = Expr.Binary {
        op: "+",
        left: Expr.one,
        right: Expr.Lit { value: 3.5, tag: "rhs" },
      };
      let sameTree = tree == Expr.Binary {
        op: "+",
        left: Expr.Lit { value: 1.0 },
        right: Expr.Lit { value: 3.5, tag: "rhs" },
      };
      let diffTree = tree == Expr.Zero;
      let zeroCheck = Expr.Zero.isZero;
      let treeStr = tree.toString;
      let unitStr = Direction.North.toString;
    `);

    expect(vm.getGlobal("oppLabel")).toEqual({ kind: "String", value: "S" });
    expect(vm.getGlobal("wSouth")).toEqual({ kind: "Int", value: 20 });
    expect(vm.getGlobal("eqLit")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("sameTree")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("diffTree")).toEqual({ kind: "Boolean", value: false });
    expect(vm.getGlobal("zeroCheck")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("unitStr")).toEqual({ kind: "String", value: "Direction.North" });
    expect(vm.getGlobal("treeStr")).toEqual({
      kind: "String",
      value: "Expr.Binary { op: +, left: Expr.Lit { value: 1, tag: None }, right: Expr.Lit { value: 3.5, tag: rhs } }",
    });
  });
});

describe("VM & Compiler - Pattern Matching", () => {
  it("executes struct/trait destructuring with 'as' type narrowing, nested structs, Some/None, and if guards", () => {
    const { vm } = runQED(`
      import "math";

      trait ValueHolder { func getValue: Int; }

      struct Object2 : ValueHolder {
        public const val: Int;
        func init(v: Int) { this.val = v; }
        func getValue: Int => this.val;
      }

      struct Fallback : ValueHolder {
        public const val: Int;
        func init(v: Int) { this.val = v; }
        func getValue: Int => this.val;
      }

      trait Wrapper {}

      struct Object1 : Wrapper {
        public const sub02: ValueHolder;
        public const tag: String;
        func init(sub02: ValueHolder, tag: String) {
          this.sub02 = sub02;
          this.tag = tag;
        }
      }

      func extract(o: Wrapper): Int => match o {
        Object1 { sub02 as s: Object2, tag: "double" } => s.getValue * 2,
        Object1 { sub02 as s: Object2 } => s.getValue + 13,
        Object1 { sub02: Fallback { val } } if val > 10 => val,
        Object1 { sub02 } => sub02.getValue - 1,
        _ => -1,
      };

      let r1 = extract(Object1(Object2(29), "normal"));  // 29 + 13 = 42
      let r2 = extract(Object1(Object2(10), "double"));  // 10 * 2 = 20
      let r3 = extract(Object1(Fallback(25), "other"));  // 25 (guard true)
      let r4 = extract(Object1(Fallback(5), "other"));   // 5 - 1 = 4 (guard false -> next arm)

      // Optional Some / None + approximate equality math guard
      func classifyAngle(opt: Double?): String => match opt {
        None => "missing",
        Some(θ) if θ ~= 0 => "zero",
        Some(θ) if θ ~= π => "half-turn",
        Some(θ) if θ > 0 => "positive",
        Some(_) => "negative",
      };

      let a1 = classifyAngle(None);
      let a2 = classifyAngle(3.141592653589793);
      let a3 = classifyAngle(-1.5);
    `);

    expect(vm.getGlobal("r1")).toEqual({ kind: "Int", value: 42 });
    expect(vm.getGlobal("r2")).toEqual({ kind: "Int", value: 20 });
    expect(vm.getGlobal("r3")).toEqual({ kind: "Int", value: 25 });
    expect(vm.getGlobal("r4")).toEqual({ kind: "Int", value: 4 });
    expect(vm.getGlobal("a1")).toEqual({ kind: "String", value: "missing" });
    expect(vm.getGlobal("a2")).toEqual({ kind: "String", value: "half-turn" });
    expect(vm.getGlobal("a3")).toEqual({ kind: "String", value: "negative" });
  });

  it("evaluates, simplifies, and symbolically differentiates a recursive enum Expr AST", () => {
    const { vm } = runQED(`
      enum Expr {
        Lit { value: Double },
        Var { name: String },
        Binary { op: String, left: Expr, right: Expr },
      }

      func eval(e: Expr, x: Double): Double => match e {
        Expr.Lit { value } => value,
        Expr.Var { name } if name == "x" => x,
        Expr.Var {} => 0.0,
        Expr.Binary { op: "+", left, right } => eval(left, x) + eval(right, x),
        Expr.Binary { op: "-", left, right } => eval(left, x) - eval(right, x),
        Expr.Binary { op: "*", left, right } => eval(left, x) * eval(right, x),
        Expr.Binary {} => 0.0,
      };

      func simplify(e: Expr): Expr => match e {
        Expr.Binary { op, left, right } => {
          let node = Expr.Binary { op: op, left: simplify(left), right: simplify(right) };
          match node {
            Expr.Binary { op: "+", left: Expr.Lit { value as a }, right: Expr.Lit { value as b } } => Expr.Lit { value: a + b },
            Expr.Binary { op: "*", left: Expr.Lit { value as a }, right: Expr.Lit { value as b } } => Expr.Lit { value: a * b },
            Expr.Binary { op: "+", left: Expr.Lit { value }, right } if value ~= 0 => right,
            Expr.Binary { op: "+", left, right: Expr.Lit { value } } if value ~= 0 => left,
            Expr.Binary { op: "*", left: Expr.Lit { value }, right: _ } if value ~= 0 => Expr.Lit { value: 0.0 },
            Expr.Binary { op: "*", left: _, right: Expr.Lit { value } } if value ~= 0 => Expr.Lit { value: 0.0 },
            Expr.Binary { op: "*", left: Expr.Lit { value }, right } if value ~= 1 => right,
            Expr.Binary { op: "*", left, right: Expr.Lit { value } } if value ~= 1 => left,
            other => other,
          }
        },
        leaf => leaf,
      };

      func diffSym(e: Expr, v: String): Expr => match e {
        Expr.Lit {} => Expr.Lit { value: 0.0 },
        Expr.Var { name } if name == v => Expr.Lit { value: 1.0 },
        Expr.Var {} => Expr.Lit { value: 0.0 },
        Expr.Binary { op: "+", left, right } =>
          Expr.Binary { op: "+", left: diffSym(left, v), right: diffSym(right, v) },
        Expr.Binary { op: "*", left, right } =>
          Expr.Binary {
            op: "+",
            left: Expr.Binary { op: "*", left: diffSym(left, v), right: right },
            right: Expr.Binary { op: "*", left: left, right: diffSym(right, v) },
          },
        Expr.Binary {} => Expr.Lit { value: 0.0 },
      };

      // f(x) = x * x + 3 * x + 2  ->  f'(x) = (x + x) + 3
      const xVar = Expr.Var { name: "x" };
      const f = Expr.Binary {
        op: "+",
        left: Expr.Binary {
          op: "+",
          left: Expr.Binary { op: "*", left: xVar, right: xVar },
          right: Expr.Binary { op: "*", left: Expr.Lit { value: 3.0 }, right: xVar },
        },
        right: Expr.Lit { value: 2.0 },
      };

      const df = simplify(diffSym(f, "x"));
      let fAt4 = eval(f, 4.0);
      let dfAt4 = eval(df, 4.0);

      // Verify algebraic identity simplification: (0 + (1 * x)) -> x
      const raw = Expr.Binary {
        op: "+",
        left: Expr.Lit { value: 0.0 },
        right: Expr.Binary { op: "*", left: Expr.Lit { value: 1.0 }, right: xVar },
      };
      let simplifiedToVar = simplify(raw) == xVar;
    `);

    expect(vm.getGlobal("fAt4")).toEqual({ kind: "Double", value: 30 });
    expect(vm.getGlobal("dfAt4")).toEqual({ kind: "Double", value: 11 });
    expect(vm.getGlobal("simplifiedToVar")).toEqual({ kind: "Boolean", value: true });
  });
});

