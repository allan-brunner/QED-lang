import { describe, expect, it } from "vitest";
import { analyze } from "../../src/core/analyzer.js";
import { Compiler } from "../../src/compiler/compiler.js";
import { VM } from "../../src/vm/vm.js";

function runQED(code: string): string[] {
  const analysis = analyze(code);
  expect(analysis.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const proto = new Compiler().compileProgram(analysis.ast, false, analysis);
  const output: string[] = [];
  new VM({ stdout: (line) => output.push(line.replace(/\n$/, "")) }).run(proto);
  return output;
}

describe("Optional Ergonomics (??, ?., ?[...])", () => {
  it("evaluates ?? lazily, chains optionals, and widens numeric types safely", () => {
    const out = runQED(`
      import "io";
      let calls = 0;
      func fallback(v: Double): Double {
        calls++;
        return v;
      }

      let present: Int? = 3;
      let missing: Int? = None;
      let altMissing: Double? = None;
      let altPresent: Double? = 7.5;

      // Short-circuits RHS when LHS is present, and widens Int -> Double
      let a: Double = present ?? fallback(99.0);
      println("\${a} calls=\${calls}");

      // Evaluates RHS only when LHS is None
      let b: Double = missing ?? fallback(2.5);
      println("\${b} calls=\${calls}");

      // Chaining Optional ?? Optional ?? value
      let c = missing ?? altMissing ?? 10.0;
      let d = missing ?? altPresent ?? 10.0;
      println("\${c} \${d}");

      // Optional widening when right side is also Optional (both Some and None)
      let e: Double? = altMissing ?? present;
      let f: Double? = altMissing ?? missing;
      println("\${e.unwrapOr(-1.0)} \${f.unwrapOr(-1.0)}");

      // Block / throw fallback
      let g = try {
        missing ?? { throw ValueError("empty"); }
      } catch {
        err: ValueError => -42
      };
      println("\${g}");
    `);

    expect(out).toEqual([
      "3 calls=0",
      "2.5 calls=1",
      "10 7.5",
      "3 -1",
      "-42",
    ]);
  });

  it("supports local ?. chaining, flattening, method calls, higher-order calls, and tuple access", () => {
    const out = runQED(`
      import "io";
      let evals = 0;
      func arg(x: Double): Double { evals++; return x; }

      struct Inner {
        public const val: Int;
        public const optVal: Int?;
        func init(val: Int, optVal: Int?) {
          this.val = val;
          this.optVal = optVal;
        }
        func scale(k: Double): Double => this.val * k;
        func noop(): Void { evals += 100; }
      }

      struct Outer {
        public const inner: Inner?;
        func init(inner: Inner?) { this.inner = inner; }
      }

      let someOuter: Outer? = Outer(Inner(4, 9));
      let emptyInner: Outer? = Outer(None);
      let noneOuter: Outer? = None;

      // Local ?. works directly with .unwrapOr on non-optional fields
      println("\${someOuter?.inner?.val.unwrapOr(-1)}");
      println("\${emptyInner?.inner?.val.unwrapOr(-1)}");
      println("\${noneOuter?.inner?.val.unwrapOr(-1)}");

      // Flattening: Inner.optVal is already Int?, so ?.optVal stays Int? (not Int??)
      let flat: Int? = someOuter?.inner?.optVal;
      println("\${flat ?? 0}");

      // Optional method call short-circuits arguments & void calls
      let s1 = noneOuter?.inner?.scale(arg(2.0));
      noneOuter?.inner?.noop();
      println("\${s1 ?? -1.0} evals=\${evals}");

      let s2 = someOuter?.inner?.scale(arg(2.5));
      println("\${s2 ?? -1.0} evals=\${evals}");

      // Optional higher-order call & optional tuple access
      let xs: List<Int>? = [1, 2, 3];
      let ys: List<Int>? = None;
      let mapped1 = xs?.map(x => x * 10) ?? [];
      let mapped2 = ys?.map(x => x * 10) ?? [];
      println("\${mapped1.length} \${mapped2.length}");

      let t1: (Int, String)? = (7, "ok");
      let t2: (Int, String)? = None;
      println("\${t1?.0 ?? 0} \${t2?.1 ?? "none"}");
    `);

    expect(out).toEqual([
      "4",
      "-1",
      "-1",
      "9",
      "-1 evals=0",
      "10 evals=1",
      "3 0",
      "7 none",
    ]);
  });

  it("supports optional indexing ?[...] and optional slicing ?[a:b] without breaking ternary", () => {
    const out = runQED(`
      import "io";
      let idxCalls = 0;
      func idx(n: Int): Int { idxCalls++; return n; }

      let listSome: List<Int>? = [10, 20, 30, 40];
      let listNone: List<Int>? = None;
      let matSome: Matrix<Double>? = <1.0, 2.0; 3.0, 4.0>;
      let matNone: Matrix<Double>? = None;
      let mapSome: Map<String, Int>? = { "pi": 3 };
      let mapNone: Map<String, Int>? = None;

      // Short-circuits index expression when receiver is None
      println("\${listNone?[idx(0)] ?? -1} calls=\${idxCalls}");
      println("\${listSome?[idx(2)] ?? -1} calls=\${idxCalls}");

      // Optional 2D matrix indexing & Map lookup
      println("\${matSome?[1, 0] ?? -1.0} \${matNone?[1, 0] ?? -1.0}");
      println("\${mapSome?["pi"] ?? -1} \${mapNone?["pi"] ?? -1}");

      // Optional slicing
      let sl1 = listSome?[1:3] ?? [];
      let sl2 = listNone?[1:3] ?? [];
      println("\${sl1.length} \${sl2.length}");

      // Ternary with list literals still parses unambiguously
      let flag = true;
      let picked = flag ? [1, 2] : [3, 4];
      println("\${picked[0]} \${picked[1]}");
    `);

    expect(out).toEqual([
      "-1 calls=0",
      "30 calls=1",
      "3 -1",
      "3 -1",
      "2 0",
      "1 2",
    ]);
  });

  it("enforces static safety: rejects non-optionals, mutation through ?./?[, and checks throws", () => {
    expect(analyze(`let x = 5; let y = x ?? 1;`).ok).toBe(false);
    expect(analyze(`struct A { public const v: Int = 1; } let a = A(); let y = a?.v;`).ok).toBe(false);
    expect(analyze(`let xs = [1, 2]; let y = xs?[0];`).ok).toBe(false);

    // Disallows assignments & mutating methods through ?. or ?[
    expect(analyze(`struct A { public let v: Int = 1; } let a: A? = A(); a?.v = 2;`).ok).toBe(false);
    expect(analyze(`let xs: List<Int>? = [1, 2]; xs?[0] = 9;`).ok).toBe(false);
    expect(
      analyze(`
        struct C {
          public let n: Int = 0;
          mutating func inc(): Void { this.n += 1; }
        }
        let c: C? = C();
        c?.inc();
      `).ok
    ).toBe(false);

    // Checked throws still propagates through ?.method()
    const unhandled = analyze(`
      struct Divider {
        func inv(x: Double): Double throws MathError {
          if x == 0.0 { throw MathError("zero"); }
          return 1.0 / x;
        }
      }
      func bad(d: Divider?): Double? => d?.inv(2.0);
    `);
    expect(unhandled.ok).toBe(false);
    expect(unhandled.diagnostics[0].message).toMatch(/Unhandled error 'MathError'/);
  });
});