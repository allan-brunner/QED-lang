import { describe, it, expect } from "vitest";
import { tokenize } from "../../src/core/lexer.js";
import { Parser } from "../../src/core/parser.js";
import { TypeChecker } from "../../src/core/typechecker.js";
import { Diagnostic } from "../../src/core/diagnostics.js";

function check(code: string): { checker: TypeChecker; diagnostics: readonly Diagnostic[] } {
  const program = new Parser(tokenize(code)).parseProgram();
  const checker = new TypeChecker();
  const diagnostics = checker.checkProgram(program.stmts);
  return { checker, diagnostics };
}

describe("TypeChecker - Base", () => {
  it("checks variable declarations, inference, optionals, blocks, and contextual empty Map/Set", () => {
    expect(check(`
        let x = 10;
        const y: Int? = None;
        let m: Map<String, Int> = {};
        let s: Set<Int> = {};
        let res: Int = {
          let a = x + 5;
          let b: Int = x div 2;
          if a == 15 { a } else => 0
        };
      `).diagnostics).toEqual([]);
  });

  it("rejects type mismatches, const reassignment, undefined vars, and unreachable code", () => {
    expect(check('let x: Int = "oops";').diagnostics[0].message).toMatch(/Cannot assign 'String'/);
    expect(check("const a = 1; a = 2;").diagnostics[0].message).toMatch(/Cannot reassign constant/);
    expect(check("let a = unknownVar;").diagnostics[0].message).toMatch(/Undefined identifier/);
    expect(check("let a = None;").diagnostics[0].message).toMatch(/Cannot infer type/);
    expect(check("let a = { 1 2 };").diagnostics[0].message).toMatch(/Unreachable code/);
  });

  it("infers typed vectors/matrices, promotes numerics, and enforces strict linear algebra", () => {
    expect(
      check(`
        let vi = <1, 2, 3>;                    // Vector<Int>
        let vf = <1, 2.5, 3>;                  // Vector<Double>
        let vd: Vector = vi;                   // Vector<Int> widens to Vector<Double>
        let vc = 2i * vi;                      // Vector<Complex>
        let dot: Double = vi * vf;              // Dot product -> Double
        let scaled: Vector<Double> = vi / 2;   // Int / Int -> Double
        let m = <1, 2; 3, 4>;                  // Matrix<Int>
        let mv: Vector<Double> = m * vf;        // Matrix * Vector -> Vector<Double>
        let cell: Int = m[0, 1];
        let row: Vector<Int> = m[0];
        let cp: Vector<Int> = vi cross <4, 5, 6>;
      `).diagnostics
    ).toEqual([]);

    // Strict linear algebra rejections
    expect(check("let x = <1, 2> + 1;").diagnostics[0].message).toMatch(/cannot be applied/);
    expect(check("let x = <1, 2; 3, 4> + 1;").diagnostics[0].message).toMatch(/cannot be applied/);
    expect(check("let x = 2 cross <1, 2, 3>;").diagnostics[0].message).toMatch(/cannot be applied/);
    expect(check("let x = 1 / <1, 2>;").diagnostics[0].message).toMatch(/cannot be applied/);
    expect(check('let x = <1, "a">;').diagnostics[0].message).toMatch(/must be numeric/);
    expect(check("let x: Vector<String> = <>;").diagnostics[0].message).toMatch(/must be numeric/);
  });

  it("checks lists, dynamic ranges, sets, maps, contextual empty literals, indexing & slicing", () => {
    expect(check(`
      let nums = [1, 2, 3];                        // List<Int>
      let mixed: List<Float> = [1, 2.5];           // Element widening
      let optList = [1, None];                     // List<Int?>
      let nested: List<List<Int>> = [[], [1, 2]];  // Contextual empty inner list
      let range1: List<Int> = [1 to 10 by 2];
      let range2: List<Float> = [0.0 until 1.0 by 0.25];
      let range3: List<Float> = [0 until 5 by 0.5];
      let s: Set<Int> = {1, 2, 3};
      let s2 = s union {4, 5};
      let m = {"a": 1, "b": 2.5};                  // Map<String, Float>
      let m2: Map<String, Int>? = {};              // Contextual optional empty map

      let first: Int = nums[0];
      let sub: List<Int> = nums[1:3];
      let val: Double = m["a"];
      nums[0] = 99;
      m["c"] = 3;
      let hasKey: Boolean = "a" in m;
      let hasElem: Boolean = 2 in s2;
    `).diagnostics
    ).toEqual([]);

    // Rejections
    expect(check("let a = [];").diagnostics[0].message).toMatch(/Cannot infer element type/);
    expect(check('let a = [1, "oops"];').diagnostics[0].message).toMatch(/Incompatible List element types/);
    expect(check("let a: List<Int> = [1]; let b: List<Float> = a;").diagnostics[0].message).toMatch(/Cannot assign/);
    expect(check('let r = ["a" to "z"];').diagnostics[0].message).toMatch(/must be real numeric/);
    expect(check("let r = [1i to 5i];").diagnostics[0].message).toMatch(/must be real numeric/);
    expect(check('let m = {"a": 1}; let x = m[0];').diagnostics[0].message).toMatch(/Map key/);
    expect(check('let s = "abc"; s[0] = "z";').diagnostics[0].message).toMatch(/Cannot mutate a String/);
    expect(check('let a = [1, 2]; let s = a["0":1];').diagnostics[0].message).toMatch(/must be an integer/);
  });

  it("checks while, for, break/continue, and match expressions", () => {
    expect(check(`
        let i = 0;
        while i < 5 {
            i = i + 1;
            if i == 3 { continue; }
        }

        // Loop returning a value via break -> Int?
        let found: Int? = for n in [1 to 10] {
            if n > 5 { break n; }
        };

        // Wildcard for-loop & matrix row iteration
        let sum = 0;
        for _ in [1, 2, 3] { sum = sum + 1; }
        for row in <1, 2; 3, 4> {
            let first: Int = row[0];
        }

        // Exhaustive match with numeric promotion and optional matching
        let label: Float = match i {
            0 => 1,
            1 | 2 => 2.5,
            _ => 0,
        };

        let flag = true;
        let boolMatch: Int = match flag {
            true => 1,
            false => 0,
        };

        let opt: Int? = None;
        let unwrapped: Int = match opt {
            None => 0,
            1 => 10,
            _ => -1,
        };

        // Side-effecting match without wildcard is allowed
        match i {
            0 => { sum = 0; },
        }
    `).diagnostics
    ).toEqual([]);

    // Rejections
    expect(check("while 1 { }").diagnostics[0].message).toMatch(/must be Boolean/);
    expect(check("for x in 42 { }").diagnostics[0].message).toMatch(/not iterable/);
    expect(check("for x in [1, 2] { x = 3; }").diagnostics[0].message).toMatch(/Cannot reassign constant/);
    expect(check("break;").diagnostics[0].message).toMatch(/inside a loop/);
    expect(check("continue;").diagnostics[0].message).toMatch(/inside a loop/);
    expect(check("return 1;").diagnostics[0].message).toMatch(/inside a function/);
    expect(check("for x in [1, 2] { if x == 1 { break; } else { break x; } }").diagnostics[0].message).toMatch(/Cannot mix/);
    expect(check('let x = match 1 { "a" => 1, _ => 2 };').diagnostics[0].message).toMatch(/cannot match/);
    expect(check("let x = match 1 { 0 => 1, 1 => 2 };").diagnostics[0].message).toMatch(/Non-exhaustive/);
    expect(check('let x = match 1 { 0 => 1, _ => "two" };').diagnostics[0].message).toMatch(/Incompatible 'match' arm types/);
    expect(check("let x = _;").diagnostics[0].message).toMatch(/Wildcard '_'/);
  });

  it("supports two-pass hoisting, recursion, functions, classes, inheritance, and this", () => {
    expect(check(`
      // Mutual recursion (requires two-pass hoisting)
      func isEven(n: Int): Boolean => n == 0 ? true : isOdd(n - 1);
      func isOdd(n: Int): Boolean => n == 0 ? false : isEven(n - 1);

      // Inferred return type & parameterless computed function
      func square(x: Int) => x * x;
      func pi: Float => 3.14159;
      let sq: Int = square(4);
      let circleArea: Double = pi * 2 ** 2;

      // Forward class inheritance & self-referential fields
      struct Vec2 : Shape {
        let x: Float = 0.0;
        let y: Float = 0.0;
        const dim: Int = 2;

        func init(x: Float, y: Float) {
          this.x = x;
          this.y = y;
        }

        func getId(): Int => 0;

        func norm: Double {
          return (this.x ** 2 + this.y ** 2).sqrt;
        }
      }

      trait Shape {
        func getId(): Int;
      }

      let v = Vec2(3.0, 4.0);
      let s: Shape = v;            // Subclass assignability
      let n: Double = v.norm;      // Auto-invoked parameterless method
      let id: Int = v.getId();     // Inherited method
      v.x = 1.0;
    `).diagnostics
    ).toEqual([]);

    // Rejections
    expect(check("trait A : B {} trait B : A {}").diagnostics[0].message).toMatch(/Circular trait inheritance/);
    expect(check("struct A : Missing {}").diagnostics[0].message).toMatch(/not a trait/);
    expect(check("let x = this;").diagnostics[0].message).toMatch(/inside an instance method/);
    expect(check("func bad(x: Int): Int { if x > 0 { return 1; } }").diagnostics[0].message).toMatch(/body evaluates to 'Void'/);
    expect(check("func f(x: Int): Int => x; let a = f(1, 2);").diagnostics[0].message).toMatch(/No overload of 'f'/);
    expect(check("struct C { const k: Int = 1; } let c = C(); c.k = 2;").diagnostics[0].message).toMatch(/constant field/);
    expect(check("let x = f(1); func f(a: Int) => a;").diagnostics[0].message).toMatch(/explicit return type/);
  });

  function checkWithModules(
    code: string,
    modules: Record<string, string>
  ): { checker: TypeChecker; diagnostics: readonly Diagnostic[] } {
    const loader = (path: string) => {
      const src = modules[path];
      return src !== undefined ? new Parser(tokenize(src)).parseProgram() : undefined;
    };
    const program = new Parser(tokenize(code)).parseProgram();
    const checker = new TypeChecker({ moduleLoader: loader });
    const diagnostics = checker.checkProgram(program.stmts);
    return { checker, diagnostics };
  }

  it("supports built-in module imports, user file imports, and built-in properties/methods", () => {
    expect(check(`
        import "math";
        import "linalg";
        import "io";

        // Math module & widening (Int -> Double)
        let angle: Double = sin(π / 2) + cos(0);
        let g: Int = gcd(12, 18);

        // Numeric & Complex properties
        let s: Double = 9.sqrt;
        let z = 3 + 4i;
        let r: Double = z.re;
        let mag: Double = z.abs;
        let conj: Complex = z.conj;
        let txt: String = 42.toString;

        // Vector & Matrix properties/methods
        let v = <3, 4>;
        let n: Double = v.norm;
        let u: Vector<Double> = v.unit;
        let d: Double = v.dot(<1, 0>);
        let id: Matrix<Double> = identity(3);
        let inv: Matrix<Double> = id.T.inv;
        let tr: Double = id.trace;

        // Collections & Optional helpers
        let xs = [1, 2, 3];
        xs.push(4);
        let top: Int? = xs.pop();
        let safe: Int = top.unwrapOr(0);
        let hasTwo: Boolean = xs.contains(2);

        let m = {"a": 1};
        let vOpt: Int? = m.get("a");
        let ks: List<String> = m.keys;
        println("done");
    `).diagnostics
    ).toEqual([]);

    // User module import + inheritance across files
    expect(checkWithModules(
      `
        import "shapes";
        struct Circle : Shape {
          let r: Double = 1.0;
          func getId(): Int => 1;
        }
        let c = Circle();
        let id: Int = c.getId();
        let d: Double = scale(2.0);
      `,
      {
        shapes: `
          trait Shape {
            func getId(): Int;
          }
          func scale(x: Double): Double => x * 2.0;
        `,
      }
    ).diagnostics
    ).toEqual([]);

    // Rejections
    expect(check('import "nonexistent";').diagnostics[0].message).toMatch(/Unknown module/);
    expect(checkWithModules('import "a";', { a: 'import "b";', b: 'import "a";' })
      .diagnostics[0].message).toMatch(/Circular import/);
    expect(check('func f() { import "math"; }').diagnostics[0].message).toMatch(/only allowed at the top level/);
    expect(check("let x = (3 + 4i).toInt;").diagnostics[0].message).toMatch(/has no property or method 'toInt'/);
    expect(check('let xs = [1, 2]; xs.push("bad");').diagnostics[0].message).toMatch(/cannot assign 'String' to 'Int'/);
  });

  it("checks Deque, Heap, and collection constructors", () => {
    expect(check(`
      let d1: Deque<Int> = Deque();
      let d2 = Deque([1, 2, 3]);
      let d3: Deque<Float> = Deque([1, 2]);
      d1.pushFront(10);
      d1.pushBack(20);
      let front: Int? = d1.front;
      let popped: Int? = d1.popBack();
      let elem: Int = d2[0];
      d2[0] = 99;
      let hasOne: Boolean = 1 in d2;
      for x in d2 { let n: Int = x; }

      let h1: Heap<Int> = Heap();
      let h2 = Heap([5, 1, 3]);
      let h3 = Heap(["c", "a", "b"]);
      h1.push(42);
      let top: Int? = h1.peek;
      let minVal: Int? = h1.pop();
      let sorted: List<Int> = h2.toList();
      for v in h2 { let n: Int = v; }

      let s1: Set<String> = Set();
      let s2 = Set([1, 2, 2]);
      let m1: Map<String, Int> = Map();
    `).diagnostics
    ).toEqual([]);

    // Rejections
    expect(check("let d = Deque();").diagnostics[0].message).toMatch(/Cannot infer element type/);
    expect(check("let h = Heap();").diagnostics[0].message).toMatch(/Cannot infer element type/);
    expect(check("let m = Map();").diagnostics[0].message).toMatch(/Cannot infer types/);
    expect(check("let h: Heap<Complex> = Heap();").diagnostics[0].message).toMatch(/must be orderable/);
    expect(check("let h = Heap([1i, 2i]);").diagnostics[0].message).toMatch(/must be orderable/);
    expect(check("let h = Heap([1, 2]); let x = h[0];").diagnostics[0].message).toMatch(/Cannot index/);
    expect(check("let d = Deque(42);").diagnostics[0].message).toMatch(/not iterable/);
  });
});

describe("TypeChecker - Exhaustive Edge Cases", () => {
  it("enforces numeric promotion, BigInt precision guards, bitwise ops, factorial, and string ops", () => {
    expect(check(`
        let bi: BigInt = 10.toBigInt;
        let bigPlusFloat: Double = bi + 1.5;   // BigInt + Float -> Double (no precision loss)
        let bigPlusInt: BigInt = bi + 5;
        let intDiv: Double = 5 / 2;
        let bitRes: Int = (~1 & 3 | 4 ^ 8) << 1 >> 1;
        let fact: Int = 5!;
        let factBig: BigInt = bi!;
        let approx: Boolean = (3.14 ~= 3.141) && (<1, 2> ~= <1.0, 2.0>);
        let matPow: Matrix<Double> = <1, 2; 3, 4> ** 2;
        let matDiv: Matrix<Double> = <1, 2; 3, 4> / 2;
        let rowMul: Vector<Int> = <1, 2> * <1, 2; 3, 4>;
        let setDiff: Set<Int> = {1, 2, 3} \\ {2};
        let strOps: Boolean = ("a" + "b" < "c") && ("a" in "abc") && ("hi".length == 2);
        let parts: List<String> = "a,b".trim.upper.split(",");
        let ch: String = "hello"[0];
        let sub: String = "hello"[1:4];
      `).diagnostics
    ).toEqual([]);

    expect(check("let b: BigInt = 1.toBigInt; let f: Float = b;").diagnostics[0].message).toMatch(/Cannot assign/);
    expect(check("let x = 1i < 2i;").diagnostics[0].message).toMatch(/cannot be applied/);
    expect(check("let x = 1.5 & 2;").diagnostics[0].message).toMatch(/cannot be applied/);
    expect(check("let x = 3.5!;").diagnostics[0].message).toMatch(/cannot be applied/);
    expect(check("let x = ~1.5;").diagnostics[0].message).toMatch(/cannot be applied/);
    expect(check("let x = <1, 2; 3, 4> ** 0.5;").diagnostics[0].message).toMatch(/cannot be applied/);
    expect(check("let x = {1, 2} union {1.5};").diagnostics[0].message).toMatch(/cannot be applied/);
  });

  it("checks first-class functions, nested block functions, shadowing, and scoping", () => {
    expect(check(`
        func add(a: Int, b: Int): Int => a + b;
        func apply(f: (Int, Int) -> Int, x: Int, y: Int): Int => f(x, y);
        let fnVar: (Int, Int) -> Int = add;
        let r1: Int = apply(fnVar, 2, 3);

        // Nested function inside a block & variable shadowing
        let x = 1;
        let r2: Int = {
          let x = "shadowed";
          func helper(n: Int): Int => n + x.length;
          helper(10)
        };
        let stillInt: Int = x + 1;
      `).diagnostics
    ).toEqual([]);

    expect(check("let x = 1; x();").diagnostics[0].message).toMatch(/Cannot call value of non-function type/);
    expect(check("let a = 1; let a = 2;").diagnostics[0].message).toMatch(/already declared/);
    expect(check("func f(a: Int, a: Int): Int => a;").diagnostics[0].message).toMatch(/Duplicate parameter/);
    expect(check("for x in [1, 2] { } let y = x;").diagnostics[0].message).toMatch(/Undefined identifier/);
    expect(check("func f() { struct Local {} }").diagnostics[0].message).toMatch(/only allowed at the top level/);
  });

  it("checks multi-level inheritance, untyped class fields, optional edge cases, and divergence", () => {
    expect(check(`
        trait A { func val(): Int; }
        trait B : A { func tag(): String; }
        struct C : B {
          let base = 10;
          func val(): Int => this.base; func tag(): String => "ok";
        }
        struct D : A {
          func val(): Int => 20;
        }
        let c = C();
        let asA: A = c;
        let listOfA: List<A> = [c, D()];

        // Optional contextual literals & branching
        let ov: Vector<Int>? = <>;
        let ol: List<Int>? = [];
        let branchOpt: Int? = if true { 1 } else { None };
        let isNull: Boolean = branchOpt == None && branchOpt.isNone;
        let unwrapped: Int = branchOpt.unwrap();

        // Divergence (Never) in if/match inside typed function
        func guarded(x: Int): Int {
          let v: Int = if x < 0 { return -1; } else { x };
          match v {
            0 => { return 0; },
            _ => v * 2,
          }
        }

        // Multiple break types merging into Float?
        let loopVal: Float? = while true {
          if true { break 1; } else { break 2.5; }
        };
      `).diagnostics
    ).toEqual([]);

    expect(check("let x: Ghost = 1;").diagnostics[0].message).toMatch(/Unknown type 'Ghost'/);
    expect(check("struct A { let x = None; }").diagnostics[0].message).toMatch(/Cannot infer type of field/);
  });

  it("populates exprTypes side-table with contextual resolved types", () => {
    const program = new Parser(tokenize("let m: Map<String, Int> = {};")).parseProgram();
    const checker = new TypeChecker();
    checker.checkProgram(program.stmts);

    const decl = program.stmts[0];
    expect(decl.kind).toBe("VarDecl");
    if (decl.kind === "VarDecl") {
      expect(checker.exprTypes.get(decl.initializer!)).toEqual({
        kind: "Map",
        key: { kind: "Primitive", name: "String" },
        value: { kind: "Primitive", name: "Int" },
      });
    }
  });
});

describe("TypeChecker - Structs, Traits, Visibility, Definite Init, mutating, static & with", () => {
  it("enforces definite initialization of uninitialized non-optional fields and const assignment in init", () => {
    expect(
      check(`
        struct Point {
          public const x: Double;
          public const y: Double;
          public let label: String?; // optional defaults to None

          func init(x: Double, y: Double) {
            this.x = x;
            if y < 0 {
              this.y = 0.0;
            } else {
              this.y = y;
            }
          }
        }
        let p = Point(1.0, 2.0);
      `).diagnostics
    ).toEqual([]);

    // Missing init when non-optional uninitialized field exists
    expect(check("struct A { const x: Int; }").diagnostics[0].message)
      .toMatch(/declares no 'init'/);

    // Uninitialized field missing on one branch or before early return
    expect(check(`
      struct A {
        const x: Int;
        func init(flag: Boolean) {
          if flag { this.x = 1; }
        }
      }
    `).diagnostics[0].message).toMatch(/must initialize non-optional field/);

    expect(check(`
      struct A {
        const x: Int;
        func init(flag: Boolean) {
          if flag { return; }
          this.x = 1;
        }
      }
    `).diagnostics[0].message).toMatch(/must initialize non-optional field/);

    // Reading before init & reassigning const in init
    expect(check(`
      struct A {
        const x: Int;
        func init() { let a = this.x; this.x = 1; }
      }
    `).diagnostics[0].message).toMatch(/cannot be read before it is initialized/);

    expect(check(`
      struct A {
        const x: Int;
        func init() { this.x = 1; this.x = 2; }
      }
    `).diagnostics[0].message).toMatch(/Cannot reassign constant field/);
  });

  it("enforces visibility (public, private, private(set)), mutating func, static, with {}, and trait conformance", () => {
    expect(
      check(`
        trait Describable { func label: String; }
        trait Measurable : Describable {
          func area: Double;
          mutating func scale(k: Double): Void;
        }

        struct Rect : Measurable {
          public const label: String;
          public private(set) let w: Double;
          private let h: Double;
          public static const unit: Rect = Rect("unit", 1.0, 1.0);

          private func init(label: String, w: Double, h: Double) {
            this.label = label;
            this.w = w;
            this.h = h;
          }

          public static func make(w: Double, h: Double): Rect => Rect("rect", w, h);
          func area: Double => this.w * this.h;
          mutating func scale(k: Double): Void { this.w *= k; this.h *= k; }
          func resized(w: Double): Rect => this with { w: w };
        }

        let r = Rect.make(3.0, 4.0);
        let u = Rect.unit;
        let wRead: Double = r.w;
        r.scale(2.0);
        const r2 = r with { label: "renamed" };
        let m: Measurable = r;
        let lbl: String = m.label;
      `).diagnostics
    ).toEqual([]);

    // private & private(set) enforcement (including `with`)
    expect(check("struct A { private let x = 1; } let a = A(); let v = a.x;").diagnostics[0].message)
      .toMatch(/Cannot access private field/);
    expect(check("struct A { public private(set) let x = 1; } let a = A(); a.x = 2;").diagnostics[0].message)
      .toMatch(/Cannot modify private field/);
    expect(check("struct A { public private(set) let x = 1; } let a = A(); let b = a with { x: 2 };").diagnostics[0].message)
      .toMatch(/Cannot access private field|Cannot modify private field/);

    // mutating func rules
    expect(check("struct A { let x = 1; func bad(): Void { this.x = 2; } }").diagnostics[0].message)
      .toMatch(/non-mutating method/);
    expect(check("struct A { let x = 1; mutating func bump(): Void { this.x++; } } const a = A(); a.bump();").diagnostics[0].message)
      .toMatch(/immutable constant/);
    expect(check("struct A { let x = 1; mutating func bump(): Void { this.x++; } } let a = A(); let f = a.bump;").diagnostics[0].message)
      .toMatch(/Cannot capture mutating method/);

    // static & trait rules
    expect(check("struct A { let x = 1; static func bad(): Int => this.x; }").diagnostics[0].message)
      .toMatch(/instance method/);
    expect(check("trait T { func f(): Int; } let t = T();").diagnostics[0].message)
      .toMatch(/Cannot instantiate trait/);
    expect(check("trait T { func f(): Int; } struct S : T {}").diagnostics[0].message)
      .toMatch(/does not implement required trait method/);
    expect(check("trait T { func f(): Int; } struct S : T { mutating func f(): Int => 1; }").diagnostics[0].message)
      .toMatch(/Mutating method/);
  });
});

describe("TypeChecker - inout Parameters", () => {
  it("checks inout declarations, call-site forwarding, overloading by inout mode, traits, and first-class functions", () => {
    expect(
      check(`
        trait Accumulator {
          func addInto(inout total: Double, amount: Double): Void;
        }

        struct Adder : Accumulator {
          func addInto(inout total: Double, amount: Double): Void {
            total += amount;
          }
        }

        func bump(inout x: Int): Int {
          x += 1;
          return x;
        }
        // Overloading by inout mode is allowed
        func bump(x: Int): Int => x + 1;

        func forward(inout v: Int): Int => bump(inout v);

        let a = 10;
        let r1: Int = forward(inout a);
        let r2: Int = bump(a);

        // First-class function & lambda with inout
        let f: (inout Int) -> Int = bump;
        let r3: Int = f(inout a);
        let inc: (inout Int) -> Void = (inout n) => { n++; };
        inc(inout a);

        // Indexed elements (including Matrix rows) and struct fields
        let M = <1.0, 2.0; 3.0, 4.0>;
        func zeroVecInPlace(inout v: Vector<Double>): Void { v[0] = 0.0; }
        zeroVecInPlace(inout M[0]);

        let acc: Accumulator = Adder();
        let sum = 0.0;
        acc.addInto(inout sum, 5.5);
      `).diagnostics
    ).toEqual([]);
  });

  it("rejects const targets, type widening on inout, overlapping aliases, closure capture, and mode mismatches", () => {
    // Missing or unexpected 'inout' at call site
    expect(check(`
      func inc(inout x: Int): Void { x++; }
      let a = 1;
      inc(a);
    `).diagnostics[0].message).toMatch(/No overload|must be passed with 'inout'/);

    expect(check(`
      func read(x: Int): Int => x;
      let a = 1;
      read(inout a);
    `).diagnostics[0].message).toMatch(/No overload|not 'inout'/);

    // Const variable, const struct field, and non-mutating 'this' rejected
    expect(check(`
      func inc(inout x: Int): Void { x++; }
      const a = 1;
      inc(inout a);
    `).diagnostics[0].message).toMatch(/Cannot pass constant 'a' as 'inout'/);

    expect(check(`
      struct Box { let v: Int = 1; }
      func inc(inout x: Int): Void { x++; }
      const b = Box();
      inc(inout b.v);
    `).diagnostics[0].message).toMatch(/immutable constant/);

    expect(check(`
      struct Box {
        let v: Int = 1;
        func bad(): Void { inc(inout this.v); }
      }
      func inc(inout x: Int): Void { x++; }
    `).diagnostics[0].message).toMatch(/non-mutating method/);

    // Invariance: Int cannot widen to inout Double
    expect(check(`
      func half(inout x: Double): Void { x /= 2; }
      let n: Int = 4;
      half(inout n);
    `).diagnostics[0].message).toMatch(/requires exact type 'Double', got 'Int'/);

    // Overlapping inout targets rejected (same var, or parent + field)
    expect(check(`
      func swap(inout a: Int, inout b: Int): Void { let t = a; a = b; b = t; }
      let x = 1;
      swap(inout x, inout x);
    `).diagnostics[0].message).toMatch(/Overlapping 'inout' arguments/);

    expect(check(`
      struct Point { let x: Int = 1; }
      func f(inout p: Point, inout n: Int): Void {}
      let p = Point();
      f(inout p, inout p.x);
    `).diagnostics[0].message).toMatch(/Overlapping 'inout' arguments/);

    // Closure / nested function cannot capture inout parameter (read or write)
    expect(check(`
      func badRead(inout x: Int): () -> Int => () => x;
    `).diagnostics[0].message).toMatch(/Cannot capture 'inout' parameter 'x'/);

    expect(check(`
      func badWrite(inout x: Int): Void {
        func inner(): Void { x = 2; }
        inner();
      }
    `).diagnostics[0].message).toMatch(/Cannot capture 'inout' parameter 'x'/);

    // String element cannot be passed as inout
    expect(check(`
      func f(inout s: String): Void {}
      let text = "abc";
      f(inout text[0]);
    `).diagnostics[0].message).toMatch(/Cannot pass a String element as 'inout'/);

    // Trait conformance requires matching inout mode
    expect(check(`
      trait T { func f(inout x: Int): Void; }
      struct S : T { func f(x: Int): Void {} }
    `).diagnostics[0].message).toMatch(/does not implement required trait method/);
  });
});

describe("TypeChecker - Operator Overloading", () => {
  it("checks binary, unary, symmetric scalar, compound, throwing, ~= within, and enum operators", () => {
    expect(
      check(`
        struct Rat {
          public const n: Int;
          public const d: Int;
          func init(n: Int, d: Int) { this.n = n; this.d = d; }

          static func +(a: Rat, b: Rat): Rat => Rat(a.n * b.d + b.n * a.d, a.d * b.d);
          static func *(k: Int, r: Rat): Rat => Rat(k * r.n, r.d);
          static func *(r: Rat, k: Int): Rat => Rat(r.n * k, r.d);
          static func -(r: Rat): Rat => Rat(-r.n, r.d);
          static func /(a: Rat, b: Rat): Rat throws MathError {
            if b.n == 0 { throw MathError("zero"); }
            return Rat(a.n * b.d, a.d * b.n);
          }
          static func ==(a: Rat, b: Rat): Boolean => a.n * b.d == b.n * a.d;
          static func ~=(a: Rat, b: Rat): Boolean => (a.n / a.d) ~= (b.n / b.d);
          static func ~=(a: Rat, b: Rat, tol: Double): Boolean => (a.n / a.d) ~= (b.n / b.d) within tol;
        }

        enum Expr {
          Lit { v: Double },
          Add { l: Expr, r: Expr },
          static func +(a: Expr, b: Expr): Expr => Expr.Add { l: a, r: b };
          static func +(a: Expr, k: Double): Expr => Expr.Add { l: a, r: Expr.Lit { v: k } };
        }

        let r = Rat(1, 2);
        let s: Rat = -r + 2r + r * 3;
        r += s;
        let eq: Boolean = r == s;
        let neq: Boolean = r != s;
        let ap1: Boolean = r ~= s;
        let ap2: Boolean = r ~= s within 1e-3;
        let e: Expr = Expr.Lit { v: 1.0 } + 2; // Int widens to Double

        func safeDiv(a: Rat, b: Rat): Rat throws MathError => a / b;
      `).diagnostics
    ).toEqual([]);
  });

  it("enforces orphan rule, arity, inout ban, Boolean equality return, visibility, throws, and ambiguity", () => {
    // Orphan rule: must involve declaring struct/enum
    expect(check(`
      struct A { static func +(x: Int, y: Int): Int => x + y; }
    `).diagnostics[0].message).toMatch(/must have at least one parameter of type 'A'/);

    // Invalid arity
    expect(check(`
      struct A { static func *(a: A): A => a; }
    `).diagnostics[0].message).toMatch(/cannot be declared with 1 parameter/);

    expect(check(`
      struct A { static func !(a: A, b: A): Boolean => true; }
    `).diagnostics[0].message).toMatch(/cannot be declared with 2 parameter/);

    // No inout in operators
    expect(check(`
      struct A { static func +(inout a: A, b: A): A => a; }
    `).diagnostics[0].message).toMatch(/cannot have 'inout' parameters/);

    // == / != / ~= must return Boolean
    expect(check(`
      struct A { static func ==(a: A, b: A): Int => 1; }
    `).diagnostics[0].message).toMatch(/Operator '==' must return 'Boolean'/);

    expect(check(`
      struct A { static func ~=(a: A, b: A): Double => 0.0; }
    `).diagnostics[0].message).toMatch(/Operator '~=' must return 'Boolean'/);

    // Private operator blocked externally
    expect(check(`
      struct A { private static func +(a: A, b: A): A => a; }
      let x = A() + A();
    `).diagnostics[0].message).toMatch(/Cannot access private method '\+'/);

    // Unhandled throws in operator inside non-throwing function
    expect(check(`
      struct A { static func /(a: A, b: A): A throws MathError { throw MathError("x"); } }
      func bad(a: A, b: A): A => a / b;
    `).diagnostics[0].message).toMatch(/Unhandled error 'MathError'/);

    // Ambiguous cross-type operator
    expect(check(`
      struct A { static func +(a: A, b: B): Int => 1; }
      struct B { static func +(a: A, b: B): Int => 2; }
      let r = A() + B();
    `).diagnostics[0].message).toMatch(/Ambiguous overload for operator '\+'/);
  });
});

describe("TypeChecker - Linear & Nonlinear Solvers (solve, solveSystem, leastSquares)", () => {
  it("checks solve, solveSystem, and leastSquares overloads, contextual lambdas, and throws MathError", () => {
    expect(
      check(`
        import "linalg";
        import "analysis";

        // Top-level calls are allowed without try / catch
        let lin: Vector<Double> = solve(<2.0, 1.0; 1.0, 3.0>, <5.0, 5.0>);
        let linWiden: Vector<Double> = solve(<2, 1; 1, 3>, <5, 5>);

        // 2-arg (F(x) = 0) and 3-arg (F(x) = target) with inferred lambda parameter type
        let r1: Vector<Double> = solveSystem(v => <v[0]**2 - 4, v[1] - 1>, <1.0, 0.0>);
        let r2: Vector<Double> = solveSystem(v => <v[0] + v[1], v[0] - v[1]>, <3.0, 1.0>, <0.0, 0.0>);
        let f1: Vector<Double> = leastSquares(v => <v[0] - 1, v[0] - 2>, <0.0>);
        let f2: Vector<Double> = leastSquares(p => <p[0], 2 * p[0]>, <1.0, 3.0>, <0.0>);

        // Inside functions: either propagate with 'throws MathError' or catch it
        func runAll(A: Matrix, b: Vector): Vector throws MathError {
          let x0 = solve(A, b);
          return solveSystem(v => A * v - b, x0);
        }

        func safeSolve(A: Matrix, b: Vector): Vector {
          return try {
            solve(A, b)
          } catch {
            _: MathError => zeroVec(A.cols)
          };
        }
      `).diagnostics
    ).toEqual([]);

    // Unhandled MathError inside non-throwing functions must be rejected
    expect(
      check(`
        import "linalg";
        func bad(A: Matrix, b: Vector): Vector => solve(A, b);
      `).diagnostics[0].message
    ).toMatch(/Unhandled error 'MathError'/);

    expect(
      check(`
        import "analysis";
        func bad(): Vector => solveSystem(v => v, <1.0>);
      `).diagnostics[0].message
    ).toMatch(/Unhandled error 'MathError'/);

    expect(
      check(`
        import "analysis";
        func bad(): Vector => leastSquares(v => v, <1.0>, <0.0>);
      `).diagnostics[0].message
    ).toMatch(/Unhandled error 'MathError'/);

    // Invalid arity / argument types
    expect(
      check(`
        import "analysis";
        let x = solveSystem(v => v);
      `).diagnostics[0].message
    ).toMatch(/No overload of 'solveSystem'/);

    expect(
      check(`
        import "linalg";
        let x = solve(<1.0, 2.0>, <1.0, 2.0>);
      `).diagnostics[0].message
    ).toMatch(/cannot assign 'Vector<Double>' to 'Matrix<Double>'/);
  });
});

describe("TypeChecker - Tagged Enums", () => {
  it("checks unit and payload variants, omitted optionals, trait conformance, methods, and exhaustive unit match", () => {
    expect(
      check(`
        trait Describable { func label: String; }

        enum Direction : Describable {
          North,
          South,
          East,
          West,

          public static const defaultDir: Direction = Direction.North;
          private static const secretCode: Int = 42;

          func label: String => match this {
            Direction.North => "N",
            Direction.South => "S",
            Direction.East => "E",
            Direction.West => "W",
          };

          public static func code(): Int => Direction.secretCode;
        }

        enum Expr {
          Zero,
          Lit { value: Double, tag: String? },
          Binary { op: String, left: Expr, right: Expr },

          func isZero: Boolean => this == Expr.Zero;
        }

        let d: Direction = Direction.defaultDir;
        let asTrait: Describable = d;
        let lbl: String = asTrait.label;
        let c: Int = Direction.code();

        // Int widens to Double in payload fields; optional 'tag' may be omitted
        let e1: Expr = Expr.Lit { value: 2 };
        let e2: Expr = Expr.Lit { value: 3.5, tag: "pi" };
        let e3: Expr = Expr.Binary { op: "+", left: e1, right: Expr.Zero };
        let z: Boolean = e3.isZero;
      `).diagnostics
    ).toEqual([]);
  });

  it("rejects invalid enum variant construction, missing fields, non-exhaustive matches, and trait violations", () => {
    // Missing required payload field
    expect(check(`
      enum E { Pair { a: Int, b: Int } }
      let x = E.Pair { a: 1 };
    `).diagnostics[0].message).toMatch(/Missing required field 'b'/);

    // Unknown & duplicate fields
    expect(check(`
      enum E { Box { a: Int } }
      let x = E.Box { a: 1, z: 2 };
    `).diagnostics[0].message).toMatch(/has no field 'z'/);

    expect(check(`
      enum E { Box { a: Int } }
      let x = E.Box { a: 1, a: 2 };
    `).diagnostics[0].message).toMatch(/Duplicate field 'a'/);

    // Unit vs payload misuse & calling enum directly
    expect(check(`
      enum E { Unit, Data { x: Int } }
      let a = E.Unit { x: 1 };
    `).diagnostics[0].message).toMatch(/takes no fields/);

    expect(check(`
      enum E { Unit, Data { x: Int } }
      let a = E.Data;
    `).diagnostics[0].message).toMatch(/requires field values/);

    expect(check(`
      enum E { Unit }
      let a = E();
    `).diagnostics[0].message).toMatch(/Cannot call enum 'E' directly/);

    // Non-exhaustive match on unit enum & payload enum without wildcard
    expect(check(`
      enum Color { Red, Green, Blue }
      let c = Color.Red;
      let n = match c { Color.Red => 1, Color.Green => 2 };
    `).diagnostics[0].message).toMatch(/Non-exhaustive/);

    expect(check(`
      enum E { Unit, Data { x: Int } }
      let e = E.Unit;
      let n = match e { E.Unit => 1 };
    `).diagnostics[0].message).toMatch(/Non-exhaustive/);

    // Missing trait method, private static access, local enum, and 'with' on enum
    expect(check(`
      trait T { func f(): Int; }
      enum E : T { A }
    `).diagnostics[0].message).toMatch(/does not implement required trait method/);

    expect(check(`
      enum E { A, private static const k: Int = 1; }
      let x = E.k;
    `).diagnostics[0].message).toMatch(/Cannot access private field 'k' of enum 'E'/);

    expect(check(`func f(): Void { enum Local { A } }`).diagnostics[0].message)
      .toMatch(/only allowed at the top level/);

    expect(check(`
      enum E { Data { x: Int } }
      let e = E.Data { x: 1 };
      let e2 = e with { x: 2 };
    `).diagnostics[0].message).toMatch(/only be used on struct values/);
  });
});

describe("TypeChecker - Pattern Matching & Exhaustiveness", () => {
  it("checks struct/trait/enum destructuring, 'as' type narrowing, computed getters, Some/None, guards & exhaustiveness", () => {
    expect(
      check(`
        trait Inner { func getValue: Int; }
        struct Object2 : Inner {
          public const v: Int;
          func init(v: Int) { this.v = v; }
          func getValue: Int => this.v;
        }
        struct Object1 {
          public private(set) let sub02: Inner;
          private let secret: Int = 9;
          func init(sub02: Inner) { this.sub02 = sub02; }

          // Inside Object1, private fields may be matched
          func readSecret(): Int => match this {
            Object1 { secret } => secret,
          };
        }

        enum Expr {
          Zero,
          Lit { value: Double },
          Binary { op: String, left: Expr, right: Expr },
        }

        let o = Object1(Object2(10));
        // Exact struct pattern with all irrefutable sub-patterns is exhaustive without '_'
        let r1: Int = match o {
          Object1 { sub02 as s: Object2 } => s.getValue + 13,
          Object1 { sub02 } => sub02.getValue,
        };

        // Computed trait getter in pattern
        let item: Inner = Object2(5);
        let r2: Int = match item {
          Inner { getValue as val } if val > 0 => val,
          _ => 0,
        };

        // Exhaustive Optional<Expr> with nested enum destructuring
        let opt: Expr? = Expr.Lit { value: 2.0 };
        let r3: Double = match opt {
          None => 0.0,
          Some(Expr.Zero) => 0.0,
          Some(Expr.Lit { value }) => value,
          Some(Expr.Binary { op: "+", left: Expr.Lit { value }, right: _ }) => value,
          Some(Expr.Binary {}) => -1.0,
        };
      `).diagnostics
    ).toEqual([]);
  });

  it("rejects non-exhaustive matches, guarded-only coverage, visibility leaks, duplicate/or bindings, and type mismatches", () => {
    // Missing enum variant lists missing case
    expect(check(`
      enum E { A, B { x: Int }, C }
      let e: E = E.A;
      let r = match e { E.A => 1, E.C => 2 };
    `).diagnostics[0].message).toMatch(/missing variant\(s\): E\.B/);

    // Guarded arm does NOT satisfy exhaustiveness
    expect(check(`
      enum E { A, B }
      let e: E = E.A;
      let r = match e { E.A => 1, E.B if true => 2 };
    `).diagnostics[0].message).toMatch(/Non-exhaustive/);

    // Refutable nested field pattern does NOT cover variant completely
    expect(check(`
      enum E { Data { x: Int } }
      let e = E.Data { x: 1 };
      let r = match e { E.Data { x: 0 } => 1 };
    `).diagnostics[0].message).toMatch(/missing variant\(s\): E\.Data/);

    // Optional missing None or missing Some
    expect(check(`
      let opt: Int? = None;
      let r = match opt { Some(x) => x };
    `).diagnostics[0].message).toMatch(/missing 'None'/);

    // Private struct field blocked outside struct
    expect(check(`
      struct Box { private let hidden: Int = 1; }
      let b = Box();
      let r = match b { Box { hidden } => hidden };
    `).diagnostics[0].message).toMatch(/Cannot access private field 'hidden'/);

    // Bindings are const, cannot be duplicated, and cannot appear inside '|'
    expect(check(`let r = match 1 { x => { x = 2; x } };`).diagnostics[0].message)
      .toMatch(/Cannot reassign constant/);
    expect(check(`
      struct Pair { let a: Int = 1; let b: Int = 2; }
      let r = match Pair() { Pair { a as x, b as x } => x };
    `).diagnostics[0].message).toMatch(/Duplicate pattern binding 'x'/);
    expect(check(`let r = match 1 { 0 | x => 1, _ => 2 };`).diagnostics[0].message)
      .toMatch(/not allowed inside '\|'/);

    // Guard must be Boolean
    expect(check(`let r = match 1 { x if x + 1 => x, _ => 0 };`).diagnostics[0].message)
      .toMatch(/Match guard must be Boolean/);

    // Some(...) on non-Optional, unit with {}, payload without {}, type name as bare binding
    expect(check(`let r = match 1 { Some(x) => x, _ => 0 };`).diagnostics[0].message)
      .toMatch(/only match an Optional type/);
    expect(check(`
      enum E { Unit, Data { x: Int } }
      let r = match E.Unit { E.Unit {} => 1, _ => 0 };
    `).diagnostics[0].message).toMatch(/has no fields; omit '\{\}'/);
    expect(check(`
      enum E { Unit, Data { x: Int } }
      let r = match E.Unit { E.Data => 1, _ => 0 };
    `).diagnostics[0].message).toMatch(/requires '\{ \.\.\. \}'/);
    expect(check(`
      struct Point { let x: Int = 0; }
      let r = match Point() { Point => 1 };
    `).diagnostics[0].message).toMatch(/names a type/);
  });
});
