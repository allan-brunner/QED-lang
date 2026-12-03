import { describe, expect, it } from "vitest";
import { analyze } from "../../src/core/analyzer.js";
import { Compiler } from "../../src/compiler/compiler.js";
import { VM } from "../../src/vm/vm.js";

function runQED(code: string) {
  const analysis = analyze(code);
  expect(analysis.diagnostics).toEqual([]);
  const proto = new Compiler().compileProgram(
    analysis.ast,
    false,
    analysis.exprTypes,
    analysis.modules,
    analysis.resolvedNames,
    analysis.coercions
  );
  const vm = new VM();
  vm.run(proto);
  return vm;
}

describe("QED Type Soundness", () => {
  it("Rejects representation-changing covariant method overrides", () => {
    const badNum = analyze(`
      class Base { func get(): Complex => 1i; }
      class Sub inherits Base { func get(): Int => 1; }
    `);
    expect(badNum.ok).toBe(false);

    const badVec = analyze(`
      class Base { func get(): Vector<Double> => <1.0, 2.0>; }
      class Sub inherits Base { func get(): Vector<Int> => <1, 2>; }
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

  it("Rejects calling hoisted functions/classes before captured variables initialize", () => {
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

    const classHole = analyze(`
      let c = Holder();
      let x = 10;
      class Holder {
        func get(): Int => x;
      }
    `);
    expect(classHole.ok).toBe(false);

    const valid = runQED(`
      const base = 10;
      let r = addBase(5);
      func addBase(n: Int): Int => n + base;
    `);
    expect(valid.getGlobal("r")).toEqual({ kind: "Int", value: 15 });
  });

  it("Rejects reading uninitialized fields or escaping 'this' in field initializers", () => {
    const forwardField = analyze(`
      class Bad {
        let a: Int = this.b + 1;
        let b: Int = 10;
      }
    `);
    expect(forwardField.ok).toBe(false);

    const methodInInit = analyze(`
      class Bad {
        let a: Int = this.compute();
        let b: Int = 10;
        func compute(): Int => this.b;
      }
    `);
    expect(methodInInit.ok).toBe(false);

    const valid = runQED(`
      class Base {
        let x: Int = 3;
      }
      class Sub inherits Base {
        let y: Int = this.x + 1;
        let z: Int = this.y * 2;
      }
      let s = Sub();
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

    // Immutable parameters, for-loop vars, const class fields, temporaries & matrix row slices
    expect(analyze(`func f(xs: List<Int>): Void { xs.push(1); }`).ok).toBe(false);
    expect(analyze(`let M = <1, 2; 3, 4>; for row in M { row[0] = 9; }`).ok).toBe(false);
    expect(analyze(`class B { const xs: List<Int> = [1]; } let b = B(); b.xs.push(2);`).ok).toBe(false);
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

    class Box { let xs: List<Int> = [1]; }
    const box = Box();
    box.xs.push(2);
  `).ok).toBe(true);
  });
});
