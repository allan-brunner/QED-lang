import { describe, expect, it } from "vitest";
import { analyze } from "../../src/core/analyzer.js";
import { tokenize } from "../../src/core/lexer.js";
import { createModuleLoader } from "../../src/core/modules.js";
import { Parser } from "../../src/core/parser.js";
import { Compiler } from "../../src/compiler/compiler.js";
import { VM } from "../../src/vm/vm.js";

function runQED(code: string) {
  const analysis = analyze(code);
  expect(analysis.diagnostics).toEqual([]);
  const proto = new Compiler().compileProgram(analysis.ast, false, analysis);
  const vm = new VM();
  vm.run(proto);
  return vm;
}

describe("QED Type Soundness", () => {
  it("Rejects representation-changing covariant method overrides", () => {
    const badNum = analyze(`
      trait Base { func get(): Complex; }
      struct Sub : Base { func get(): Int => 1; }
    `);
    expect(badNum.ok).toBe(false);

    const badVec = analyze(`
      trait Base { func get(): Vector<Double>; }
      struct Sub : Base { func get(): Vector<Int> => <1, 2>; }
    `);
    expect(badVec.ok).toBe(false);
  });

  it("Coerces widened Complex values in branches, match, break, collections, calls, and Assign", () => {
    const vm = runQED(`
      let z1 = true ? 1 : 2i;
      let r1 = z1.re;

      let xs: List<Complex> = [1];
      xs.push(2);
      xs[0] = 3;
      let r2 = xs[0].re + xs[1].re;

      let mRes = match 1 {
        1 => 4,
        _ => 2i
      };
      let r3 = mRes.re;

      let loopRes = for i in [1 to 3] {
        if i == 1 { break 5; }
        if i == 2 { break 2i; }
      };
      let r4 = loopRes.unwrap().re;

      let opt: Complex? = None;
      let r5 = opt.unwrapOr(6).re;

      // Assign returns target type (Complex), preserving runtime kind
      let target: Complex = 1i;
      let assigned = (target = 7);
      let r6 = assigned.re;
    `);

    expect(vm.getGlobal("r1")).toEqual({ kind: "Double", value: 1 });
    expect(vm.getGlobal("r2")).toEqual({ kind: "Double", value: 5 });
    expect(vm.getGlobal("r3")).toEqual({ kind: "Double", value: 4 });
    expect(vm.getGlobal("r4")).toEqual({ kind: "Double", value: 5 });
    expect(vm.getGlobal("r5")).toEqual({ kind: "Double", value: 6 });
    expect(vm.getGlobal("r6")).toEqual({ kind: "Double", value: 7 });
  });

  it("Prevents Vector/Matrix covariance aliasing corruption and preserves empty Vector<Int> zero", () => {
    const vm = runQED(`
      let vi: Vector<Int> = <1, 2>;
      let xs: List<Vector<Double>> = [vi];
      xs[0][0] = 3.5;
      let fact = vi[0]!; // Must still be Int(1), not mutated to Double(3.5)

      let empty: Vector<Int> = <>;
      let sumFact = empty.sum!;
      let dotFact = (empty * empty)!;
    `);

    expect(vm.getGlobal("fact")).toEqual({ kind: "Int", value: 1 });
    expect(vm.getGlobal("sumFact")).toEqual({ kind: "Int", value: 1 });
    expect(vm.getGlobal("dotFact")).toEqual({ kind: "Int", value: 1 });
  });

  it("Rejects calling hoisted functions/struct before captured variables initialize", () => {
    const blockHole = analyze(`
      let res: Int = {
        let y = f();
        let x = 10;
        func f(): Int => x;
        y + 1
      };
    `);
    expect(blockHole.ok).toBe(false);

    const topHole = analyze(`
      let y = a();
      let x = 10;
      func a(): Int => b();
      func b(): Int => x;
    `);
    expect(topHole.ok).toBe(false);

    const structHole = analyze(`
      let c = Holder();
      let x = 10;
      struct Holder {
        func get(): Int => x;
      }
    `);
    expect(structHole.ok).toBe(false);

    const valid = runQED(`
      const base = 10;
      let r = addBase(5);
      func addBase(n: Int): Int => n + base;
    `);
    expect(valid.getGlobal("r")).toEqual({ kind: "Int", value: 15 });
  });

  it("Rejects reading uninitialized fields or escaping 'this' in field initializers", () => {
    const forwardField = analyze(`
      struct Bad {
        let a: Int = this.b + 1;
        let b: Int = 10;
      }
    `);
    expect(forwardField.ok).toBe(false);

    const methodInInit = analyze(`
      struct Bad {
        let a: Int = this.compute();
        let b: Int = 10;
        func compute(): Int => this.b;
      }
    `);
    expect(methodInInit.ok).toBe(false);

    const valid = runQED(`
      struct Chain {
        let x: Int = 3;
        let y: Int = this.x + 1;
        let z: Int = this.y * 2;
      }
      let s = Chain();
      let out = s.z;
    `);
    expect(valid.getGlobal("out")).toEqual({ kind: "Int", value: 8 });
  });

  it("preserves element types on Matrix ** Int and empty Vector arithmetic", () => {
    const vmVec = runQED(`
    let vInt: Vector<Int> = <>;
    let vCplx: Vector<Complex> = <>;

    let a = (vInt + vInt).sum!;
    let b = (2 * vInt).sum!;
    let c = (-vInt).sum!;
    let d = (vInt * vCplx).re;
  `);
    expect(vmVec.getGlobal("a")).toEqual({ kind: "Int", value: 1 });
    expect(vmVec.getGlobal("b")).toEqual({ kind: "Int", value: 1 });
    expect(vmVec.getGlobal("c")).toEqual({ kind: "Int", value: 1 });
    expect(vmVec.getGlobal("d")).toEqual({ kind: "Double", value: 0 });
    const vmMat = runQED(`
    let M: Matrix<Int> = <1, 2; 3, 4>;
    let k = -1;
    let inv: Matrix<Double> = M ** k;
    let cell = inv[0, 0];
  `);
    expect(vmMat.getGlobal("cell")?.kind).toBe("Double");
  });

  it("enforces deep const immutability on value types, nested containers, params, and temporaries", () => {
    // Direct const mutation via method or index
    expect(analyze(`const a: List<Int> = [1 to 5]; a.push(10);`).ok).toBe(false);
    expect(analyze(`const a: List<Int> = [1 to 5]; a[0] = 99;`).ok).toBe(false);
    expect(analyze(`const s = {1, 2}; s.add(3);`).ok).toBe(false);
    expect(analyze(`const m = {"a": 1}; m["b"] = 2;`).ok).toBe(false);
    expect(analyze(`const m = {"a": 1}; m.set("b", 2);`).ok).toBe(false);
    expect(analyze(`const v = <1, 2>; v[0] = 9;`).ok).toBe(false);
    expect(analyze(`const M = <1, 2; 3, 4>; M[0, 0] = 9;`).ok).toBe(false);

    // Nested const mutation & escaping mutating method reference
    expect(analyze(`const grid = [[1, 2]]; grid[0].push(3);`).ok).toBe(false);
    expect(analyze(`const grid = [[1, 2]]; grid[0][0] = 9;`).ok).toBe(false);
    expect(analyze(`const a = [1, 2]; let f = a.push;`).ok).toBe(false);

    // Immutable parameters, for-loop vars, const struct fields, temporaries & matrix row slices
    expect(analyze(`func f(xs: List<Int>): Void { xs.push(1); }`).ok).toBe(false);
    expect(analyze(`let M = <1, 2; 3, 4>; for row in M { row[0] = 9; }`).ok).toBe(false);
    expect(analyze(`struct B { const xs: List<Int> = [1]; } let b = B(); b.xs.push(2);`).ok).toBe(false);
    expect(analyze(`[1, 2].push(3);`).ok).toBe(false);
    expect(analyze(`let M = <1, 2; 3, 4>; M[0][1] = 9;`).ok).toBe(false);

    // Valid mutations still pass
    expect(analyze(`
    const a: List<Int> = [1 to 5];
    let b = a;
    b.push(10);

    let grid = [[1, 2]];
    grid[0].push(3);
    grid[0][0] = 9;

    let M = <1, 2; 3, 4>;
    M[0, 1] = 9;
    M[0] = <7, 8>;

    struct Box { let xs: List<Int> = [1]; }
    let box = Box();
    box.xs.push(2);
  `).ok).toBe(true);
  });

  it("enforces throws on partial built-in properties while statically proving safe math expressions", () => {
    // Provably safe: no `throws` needed
    expect(analyze(`
    import "linalg";
    func norm2d(x: Double, y: Double): Double => (x ** 2 + y ** 2).sqrt;
    func absRoot(x: Double): Double => x.abs.sqrt;
    func id3(): Matrix<Double> => identity(3);
    func fixedDet(): Int => <1, 2; 3, 4>.det;
    func fixedMean(): Double => <1.0, 2.0, 3.0>.mean;
    func complexRoot(z: Complex): Complex => z.sqrt;
  `).diagnostics).toEqual([]);

    // Genuinely partial: must declare `throws` or catch
    expect(analyze(`func badSqrt(x: Double): Double => x.sqrt;`).ok).toBe(false);
    expect(analyze(`func badComplexPow(z: Complex): Complex => (z ** 2).re.sqrt;`).ok).toBe(false);
    expect(analyze(`func badInv(M: Matrix<Double>): Matrix<Double> => M.inv;`).ok).toBe(false);
    expect(analyze(`func badDet(M: Matrix<Double>): Double => M.det;`).ok).toBe(false);
    expect(analyze(`func badUnit(v: Vector<Double>): Vector<Double> => v.unit;`).ok).toBe(false);
    expect(analyze(`func badParse(s: String): Int => s.toInt;`).ok).toBe(false);
    expect(analyze(`import "linalg"; func badId(n: Int): Matrix<Double> => identity(n);`).ok).toBe(false);

    // Declaring `throws` or catching satisfies the checker
    expect(analyze(`
    func safeSqrt(x: Double): Double throws MathError => x.sqrt;
    func safeParse(s: String): Int => try { s.toInt } catch { _: ValueError => 0 };
  `).diagnostics).toEqual([]);
  });

  it("checks 32-bit Int overflow, Int ** negative Int, symmetric round, exact Bareiss det, and scaled inv", () => {
    const vm = runQED(`
    import "math";

    let rPos = round(2.5);
    let rNeg = round(-2.5);

    let bigM: Matrix<BigInt> = <1000000000, 1; 2, 1000000000>;
    let exactDet = bigM.det; // 10^18 - 2 (would lose precision in Double!)

    let tiny = <1e-14, 0.0; 0.0, 1e-14>;
    let tinyInvOk = (tiny * tiny.inv) ~= <1.0, 0.0; 0.0, 1.0>;

    let negExpCaught = try { 2 ** -1; false } catch { _: MathError => true };
    let overflowCaught = try { 2147483647 + 1; false } catch { _: MathError => true };
    let factCaught = try { 13!; false } catch { _: MathError => true };
  `);

    expect(vm.getGlobal("rPos")).toEqual({ kind: "Int", value: 3 });
    expect(vm.getGlobal("rNeg")).toEqual({ kind: "Int", value: -3 });
    expect(vm.getGlobal("exactDet")).toEqual({ kind: "BigInt", value: 999999999999999998n });
    expect(vm.getGlobal("tinyInvOk")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("negExpCaught")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("overflowCaught")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("factCaught")).toEqual({ kind: "Boolean", value: true });
  });

  it("checks real domains of ln/log10/log2/asin/acos at compile time and runtime", () => {
    // Provably safe calls need no `throws`
    expect(analyze(`
    import "math";
    func softplus(x: Double): Double => ln(exp(x) + 1.0);
    func safeLog(x: Double): Double => log(x ** 2 + 1.0, 2);
    func safeAngle(x: Double): Double => asin(clamp(x, -1.0, 1.0)) + acos(0.5);
  `).diagnostics).toEqual([]);

    // Unproven inputs must declare `throws MathError` or catch
    expect(analyze(`import "math"; func f(x: Double): Double => ln(x);`).ok).toBe(false);
    expect(analyze(`import "math"; func f(x: Double): Double => log10(x);`).ok).toBe(false);
    expect(analyze(`import "math"; func f(x: Double): Double => asin(x);`).ok).toBe(false);
    expect(analyze(`import "math"; func f(x: Double): Double => acos(x);`).ok).toBe(false);

    // Runtime domain errors are catchable MathErrors (never silent NaN / -Infinity)
    const vm = runQED(`
    import "math";
    let lnZero = try { ln(0.0); false } catch { _: MathError => true };
    let lnNeg = try { ln(-2.0); false } catch { _: MathError => true };
    let log2Neg = try { log2(-1.0); false } catch { _: MathError => true };
    let asinHigh = try { asin(1.5); false } catch { _: MathError => true };
    let acosLow = try { acos(-1.1); false } catch { _: MathError => true };
  `);
    expect(vm.getGlobal("lnZero")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("lnNeg")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("log2Neg")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("asinHigh")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("acosLow")).toEqual({ kind: "Boolean", value: true });
  });

  it("places built-in imports in a prelude scope so user symbols can shadow them without leaking transitively", () => {
    const vm = runQED(`
    import "math";
    import "stats";

    let e = 42;
    let mean = 100;
    func min(a: Int, b: Int): Int => a < b ? a : b;
    let m = min(7, 3);
  `);
    expect(vm.getGlobal("e")).toEqual({ kind: "Int", value: 42 });
    expect(vm.getGlobal("mean")).toEqual({ kind: "Int", value: 100 });
    expect(vm.getGlobal("m")).toEqual({ kind: "Int", value: 3 });

    // Transitive built-in imports in a user module must not pollute the importer
    const loader = (path: string) =>
      path === "helper"
        ? new Parser(tokenize(`import "math"; func area(r: Double): Double => π * r ** 2;`)).parseProgram()
        : undefined;
    expect(analyze(`import "helper"; let x = sin(1.0);`, { moduleLoader: loader }).ok).toBe(false);
  });

  it("parses <<=, >>= and div=, separates block statements across newlines, and flags forgotten semicolons", () => {
    const vm = runQED(`
    let a = 1;
    a <<= 3;
    let b = 64;
    b >>= 2;
    let c = 17;
    c div= 5;

    let sum = 0;
    for x in [1 to 3] {
      sum += x;
    }
    [10, 20].forEach(n => { sum += n; });

    let normVal = 0.0;
    if sum > 0 {
      normVal = 1.0;
    }
    <3.0, 4.0>.norm;
  `);

    expect(vm.getGlobal("a")).toEqual({ kind: "Int", value: 8 });
    expect(vm.getGlobal("b")).toEqual({ kind: "Int", value: 16 });
    expect(vm.getGlobal("c")).toEqual({ kind: "Int", value: 3 });
    expect(vm.getGlobal("sum")).toEqual({ kind: "Int", value: 36 });

    const missingSemi = analyze(`{\n  let x = 1;\n  x + 1\n  let y = 2;\n}`);
    expect(missingSemi.ok).toBe(false);
    expect(missingSemi.diagnostics[0].message).toMatch(/Expected ';'/);
  });

  it("tags imported module type and lexer errors with the resolved module filename", () => {
    const loader = createModuleLoader((f) => ({
      "lib_type.qed": `let y: Int = "oops";`,
      "lib_lex.qed": `let z = "unclosed`,
    })[f]);

    const typeRes = analyze(`import "lib_type";\nlet x = 1;`, {
      file: "main.qed",
      moduleLoader: loader,
    });
    expect(typeRes.ok).toBe(false);
    expect(typeRes.diagnostics[0].file).toBe("lib_type.qed");

    const lexRes = analyze(`import "lib_lex";\nlet x = 1;`, {
      file: "main.qed",
      moduleLoader: loader,
    });
    expect(lexRes.ok).toBe(false);
    expect(lexRes.diagnostics[0].file).toBe("lib_lex.qed");
  });
});
