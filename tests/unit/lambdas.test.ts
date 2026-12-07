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
    analysis.coercions,
    analysis.structTraits,
  );
  const output: string[] = [];
  const vm = new VM({ maxSteps: 100_000, stdout: (s) => output.push(s) });
  vm.run(proto);
  return { vm, output };
}

describe("Lambdas & Functional Collection Methods", () => {
  it("supports bare, parenthesized, typed, curried, closure, and method-capturing lambdas", () => {
    const { vm } = runQED(`
      let double: (Int) -> Int = x => x * 2;
      let add = (a: Int, b: Int) => a + b;
      let zero = () => 42;
      let curried: (Int) -> (Int) -> Int = a => b => a + b;

      let offset = 10;
      let shifted: (Int) -> Int = x => {
        let tmp = x + offset;
        tmp * 2
      };

      // Lambdas work inside if/while/for conditions without breaking '=>' bodies
      let xs = [1, 2, 3, 4];
      let hasEven = if xs.any(x => x % 2 == 0) => "yes" else => "no";

      // Capturing 'this' inside a struct method lambda
      struct Scaler {
        let k: Int = 3;
        func scale(nums: List<Int>): List<Int> => nums.map(n => n * this.k);
      }
      let scaled = Scaler().scale([1, 2, 3]);

      let r1 = double(5);
      let r2 = add(3, 4);
      let r3 = zero();
      let r4 = curried(6)(7);
      let r5 = shifted(5);
    `);

    expect(vm.getGlobal("r1")).toEqual({ kind: "Int", value: 10 });
    expect(vm.getGlobal("r2")).toEqual({ kind: "Int", value: 7 });
    expect(vm.getGlobal("r3")).toEqual({ kind: "Int", value: 42 });
    expect(vm.getGlobal("r4")).toEqual({ kind: "Int", value: 13 });
    expect(vm.getGlobal("r5")).toEqual({ kind: "Int", value: 30 });
    expect(vm.getGlobal("hasEven")).toEqual({ kind: "String", value: "yes" });
    expect(vm.getGlobal("scaled")).toEqual({
      kind: "List",
      elements: [{ kind: "Int", value: 3 }, { kind: "Int", value: 6 }, { kind: "Int", value: 9 }],
    });
  });

  it("supports map, flatMap, filter, reduce, any, all, find, forEach, appending, concat, sorted, sortedBy", () => {
    const { vm, output } = runQED(`
      import "io";
      import "math";

      const nums = [1 to 5];
      let squares = nums.map(x => x ** 2);
      let evens = nums.filter(x => x % 2 == 0);
      let sum = nums.reduce(0, (acc, x) => acc + x);
      let doubled = nums.flatMap(x => [x, x * 10]);
      let found = nums.find(x => x > 3).unwrapOr(-1);
      let allPos = nums.all(x => x > 0);
      let withSix = nums.appending(6).concat([7, 8]);
      let desc = [3, 1, 4, 2].sortedBy((a, b) => a > b);
      let asc = [3, 1, 4, 2].sorted();

      // Native functions work directly as callbacks
      let sines = [0.0, π / 2].map(sin);
      [10, 20].forEach(println);

      // Vector, Matrix, Set functional pipelines
      let v = <1, 2, 3>.map(x => x * 2).filter(x => x > 2);
      let vSum = v.reduce(0, (a, b) => a + b);
      let M = <1, 2; 3, 4>.map(x => x * 10);
      let s = {1, 2, 3}.map(x => x + 10).filter(x => x >= 12);
    `);

    expect(output.join("")).toBe("10\n20\n");
    expect(vm.getGlobal("squares")).toMatchObject({ kind: "List", elements: [1, 4, 9, 16, 25].map((v) => ({ kind: "Int", value: v })) });
    expect(vm.getGlobal("evens")).toMatchObject({ kind: "List", elements: [{ kind: "Int", value: 2 }, { kind: "Int", value: 4 }] });
    expect(vm.getGlobal("sum")).toEqual({ kind: "Int", value: 15 });
    expect(vm.getGlobal("found")).toEqual({ kind: "Int", value: 4 });
    expect(vm.getGlobal("allPos")).toEqual({ kind: "Boolean", value: true });
    expect(vm.getGlobal("desc")).toMatchObject({ kind: "List", elements: [4, 3, 2, 1].map((v) => ({ kind: "Int", value: v })) });
    expect(vm.getGlobal("asc")).toMatchObject({ kind: "List", elements: [1, 2, 3, 4].map((v) => ({ kind: "Int", value: v })) });
    expect(vm.getGlobal("vSum")).toEqual({ kind: "Int", value: 10 });
    expect(vm.getGlobal("M")).toMatchObject({ kind: "Matrix", rows: 2, cols: 2 });
  });

  it("propagates throws and catches VM traps cleanly across higher-order callbacks", () => {
    const { vm } = runQED(`
      func reciprocal(x: Double): Double throws MathError {
        if x ~= 0 { throw MathError("zero"); }
        return 1.0 / x;
      }

      func invertAll(xs: List<Double>): List<Double> throws MathError =>
        xs.map(x => reciprocal(x));

      let caught = try {
        invertAll([2.0, 0.0, 4.0])
      } catch {
        e: MathError => [-1.0]
      };

      // Catching a VM trap thrown inside a lambda
      let trapCaught = try {
        [2, 0].map(x => 10 div x)
      } catch {
        _: MathError => [-99]
      };
    `);

    expect(vm.getGlobal("caught")).toMatchObject({ kind: "List", elements: [{ kind: "Double", value: -1 }] });
    expect(vm.getGlobal("trapCaught")).toMatchObject({ kind: "List", elements: [{ kind: "Int", value: -99 }] });

    expect(analyze(`
      func risky(x: Int): Int throws MathError { throw MathError("bad"); }
      func bad(xs: List<Int>): List<Int> => xs.map(x => risky(x));
    `).ok).toBe(false);

    expect(analyze(`let bad = <1, 2>.map(x => x.toString);`).ok).toBe(false);

    expect(() => runQED(`try { [1].map(x => { while true {} 0 }) } catch { _ => [0] };`)).toThrow(/exceeded limit/);
  });
});
