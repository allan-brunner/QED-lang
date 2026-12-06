import { describe, it, expect } from "vitest";
import { analyze } from "../../src/core/analyzer.js";
import { Compiler } from "../../src/compiler/compiler.js";
import { disassembleChunk } from "../../src/vm/disassembler.js";
import { RuntimeError, VM } from "../../src/vm/vm.js";
import { tokenize } from "../../src/core/lexer.js";
import { Parser } from "../../src/core/parser.js";

function runQED(code: string) {
  const analysis = analyze(code);
  expect(analysis.diagnostics).toEqual([]);
  const proto = new Compiler().compileProgram(analysis.ast, false, analysis.exprTypes, new Map(), analysis.resolvedNames, analysis.coercions);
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
  const proto = new Compiler().compileProgram(
    analysis.ast,
    false,
    analysis.exprTypes,
    analysis.modules,
    analysis.resolvedNames,
    analysis.coercions
  );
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

    // Return-by-value from class methods
    class Box {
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
    class Box { let v = 7; }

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

describe("VM & Compiler - Classes, Inheritance & Multi-File Imports", () => {
  it("runs classes, forward inheritance, field initializers, init, overrides, and parameterless methods", () => {
    const { vm } = runQED(`
      class Square inherits Shape {
        let size: Double = 0;

        func init(size: Double) {
          this.id = 42;
          if size < 0 { return; }
          this.size = size;
        }

        func area: Double => this.size ** 2;
        func label(): String => "Square";
      }

      class Shape {
        let id: Int = 1;
        func getId(): Int => this.id;
        func label(): String => "Shape";
      }

      class Empty {}

      let sq = Square(10);
      let area = sq.area;
      let id = sq.getId();
      let lbl = sq.label();
      let negSq = Square(-5);
      let negArea = negSq.area;
      let e = Empty();
      let asShape: Shape = sq;
      let same = asShape == sq;
    `);

    expect(vm.getGlobal("area")).toEqual({ kind: "Double", value: 100 });
    expect(vm.getGlobal("id")).toEqual({ kind: "Int", value: 42 });
    expect(vm.getGlobal("lbl")).toEqual({ kind: "String", value: "Square" });
    expect(vm.getGlobal("negArea")).toEqual({ kind: "Double", value: 0 });
    expect(vm.getGlobal("same")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("e")).toMatchObject({ kind: "Instance" });
  });

  it("supports bound methods as first-class functions, closures capturing this, and field widening", () => {
    const { vm } = runQED(`
      class Counter {
        let value: Double = 0;

        func init(start: Double) {
          this.value = start;
        }

        func add(delta: Double): Double {
          this.value = this.value + delta;
          return this.value;
        }

        func makeStepper(step: Double): () -> Double {
          func next(): Double {
            this.value = this.value + step;
            return this.value;
          }
          return next;
        }
      }

      let c = Counter(10);
      let boundAdd: (Double) -> Double = c.add;
      let afterBound = boundAdd(5);

      let stepper = c.makeStepper(2.5);
      let s1 = stepper();
      let s2 = stepper();

      c.value = 100; // Int widens to Double on member assignment
      let widened = c.value;
    `);

    expect(vm.getGlobal("afterBound")).toEqual({ kind: "Double", value: 15 });
    expect(vm.getGlobal("s1")).toEqual({ kind: "Double", value: 17.5 });
    expect(vm.getGlobal("s2")).toEqual({ kind: "Double", value: 20 });
    expect(vm.getGlobal("widened")).toEqual({ kind: "Double", value: 100 });
  });

  it("executes multi-file and diamond imports with shared state and cross-file inheritance", () => {
    const { vm } = runQEDWithModules(
      `
        import "a";
        import "b";

        class Cylinder inherits Circle {
          let height: Double = 1.0;
          func init(r: Double, h: Double) {
            this.r = r;
            this.height = h;
          }
          func volume: Double => this.area * this.height;
        }

        let cyl = Cylinder(2, 5);
        let vol = cyl.volume;
        let combined = fromA() + fromB();
      `,
      {
        base: `
          import "math";
          let initRuns = 0;
          initRuns = initRuns + 1;
          class Circle {
            let r: Double = 1.0;
            func area: Double => π * this.r ** 2;
          }
        `,
        a: `
          import "base";
          func fromA(): Int => initRuns * 10;
        `,
        b: `
          import "base";
          func fromB(): Int => initRuns;
        `,
      }
    );

    // `base` executed exactly once despite diamond import through `a` and `b`
    expect(vm.getGlobal("combined")).toEqual({ kind: "Int", value: 11 });
    expect(vm.getGlobal("vol")).toEqual({ kind: "Double", value: Math.PI * 20 });
  });
});

describe("VM & Compiler - Overloading, Overriding & super", () => {
  it("resolves overloaded top-level, local, and first-class functions by specificity", () => {
    const { vm } = runQED(`
      func describe(x: Int): String => "int:" + x;
      func describe(x: Double): String => "double:" + x;
      func describe(x: String): String => "str:" + x;
      func describe(a: Int, b: Int): String => "pair:" + (a + b);

      let a = describe(5);        // exact Int beats Double
      let b = describe(2.5);      // Float widens to Double
      let c = describe("hi");
      let d = describe(3, 4);

      // Contextual disambiguation for first-class function values
      let fInt: (Int) -> String = describe;
      let fStr: (String) -> String = describe;
      let e = fInt(9);
      let f = fStr("ok");

      // Local block overloads
      let localRes = {
        func bump(x: Int): Int => x + 1;
        func bump(s: String): Int => s.length;
        bump(10) + bump("abcd")
      };
    `);

    expect(vm.getGlobal("a")).toEqual({ kind: "String", value: "int:5" });
    expect(vm.getGlobal("b")).toEqual({ kind: "String", value: "double:2.5" });
    expect(vm.getGlobal("c")).toEqual({ kind: "String", value: "str:hi" });
    expect(vm.getGlobal("d")).toEqual({ kind: "String", value: "pair:7" });
    expect(vm.getGlobal("e")).toEqual({ kind: "String", value: "int:9" });
    expect(vm.getGlobal("f")).toEqual({ kind: "String", value: "str:ok" });
    expect(vm.getGlobal("localRes")).toEqual({ kind: "Int", value: 15 });
  });

  it("supports overloaded init constructors, overloaded methods, covariant overrides, and 3-level super chains", () => {
    const { vm } = runQED(`
      class Animal {
        let name: String = "unknown";
        func init() {}
        func init(name: String) {
          this.name = name;
        }
        func speak(): String => this.name + ": ...";
        func speak(times: Int): String => this.name + "x" + times;
        func clone(): Animal => Animal(this.name);
      }

      class Dog inherits Animal {
        func init(name: String) {
          super.init(name);
        }
        func speak(): String => super.speak() + " woof";
        // Covariant return type override (Dog <: Animal)
        func clone(): Dog => Dog(this.name);
      }

      class Puppy inherits Dog {
        func init(name: String) {
          super.init(name);
        }
        func speak(): String => super.speak() + "!";
        func makeSpeaker(): () -> String {
          func inner(): String => super.speak();
          return inner;
        }
      }

      let a0 = Animal();
      let p = Puppy("Max");
      let poly: Animal = p;

      let s1 = poly.speak();          // Dynamic dispatch through 3-level super chain
      let s2 = poly.speak(3);         // Inherited overload
      let s3 = p.makeSpeaker()();     // super inside closure
      let cloned: Dog = p.clone();    // Covariant override
    `);

    expect(vm.getGlobal("a0")).toMatchObject({ kind: "Instance" });
    expect(vm.getGlobal("s1")).toEqual({ kind: "String", value: "Max: ... woof!" });
    expect(vm.getGlobal("s2")).toEqual({ kind: "String", value: "Maxx3" });
    expect(vm.getGlobal("s3")).toEqual({ kind: "String", value: "Max: ... woof" });
    expect(vm.getGlobal("cloned")).toMatchObject({ kind: "Instance" });
  });

  it("isolates private fields and methods across inheritance via compile-time mangling", () => {
    const { vm } = runQED(`
      class Parent {
        private let x: Int = 10;
        private let doubled: Int = this.x * 2;
        protected let shared: Int = 5;

        private func compute(): Int => this.x + this.doubled;

        func bumpParent(delta: Int): Int {
          this.x += delta;
          this.x++;
          return this.compute();
        }
        func readParent(): Int => this.x;
        func parentCompute(): Int => this.compute();
      }

      class Child inherits Parent {
        // Declaring same names as Parent's private members must not collide
        private let x: String = "child";
        private func compute(): String => this.x + ":" + this.shared.toString;

        func readChild(): String => this.compute();
        func bumpShared(): Int {
          this.shared += 7;
          return this.shared;
        }
      }

      let c = Child();
      let pBefore = c.readParent();
      let pAfter = c.bumpParent(4);   // Parent.x becomes 10 + 4 + 1 = 15; 15 + 20 = 35
      let pFinal = c.readParent();
      let cBefore = c.readChild();
      let sAfter = c.bumpShared();    // shared becomes 12
      let cAfter = c.readChild();
      let pCompute = c.parentCompute();
    `);

    expect(vm.getGlobal("pBefore")).toEqual({ kind: "Int", value: 10 });
    expect(vm.getGlobal("pAfter")).toEqual({ kind: "Int", value: 35 });
    expect(vm.getGlobal("pFinal")).toEqual({ kind: "Int", value: 15 });
    expect(vm.getGlobal("cBefore")).toEqual({ kind: "String", value: "child:5" });
    expect(vm.getGlobal("sAfter")).toEqual({ kind: "Int", value: 12 });
    expect(vm.getGlobal("cAfter")).toEqual({ kind: "String", value: "child:12" });
    expect(vm.getGlobal("pCompute")).toEqual({ kind: "Int", value: 35 });
  });

  it("rejects incompatible overrides, field shadowing, and ambiguous overload calls", () => {
    const badOverride = analyze(`
      class Base { func f(x: Int): Int => x; }
      class Sub inherits Base { func f(x: Int): String => "nope"; }
    `);
    expect(badOverride.ok).toBe(false);

    const badShadow = analyze(`
      class Base { let x: Int = 1; }
      class Sub inherits Base { let x: String = "bad"; }
    `);
    expect(badShadow.ok).toBe(false);

    const ambiguous = analyze(`
      func mix(a: Int, b: Double): Int => 1;
      func mix(a: Double, b: Int): Int => 2;
      let r = mix(1, 2);
    `);
    expect(ambiguous.ok).toBe(false);
  });
});
