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
  const vm = new VM({ maxSteps: 50_000 });
  vm.run(proto);
  return vm;
}

describe("Typed throws & try / catch / finally", () => {
  it("supports typed throws, clean math composition, custom subclasses, and match-style catch", () => {
    const vm = runQED(`
      import "linalg";

      trait SolverError : Error {}

      struct SingularError : SolverError {
        public const message: String;
        func init(msg: String) {
          this.message = msg;
        }
      }

      func solveSquare(A: Matrix, b: Vector): Vector throws Error {
        if A.det ~= 0 {
          throw SingularError("singular");
        }
        return A.inv * b;
      }

      func leastSquares(A: Matrix, b: Vector): Vector throws Error =>
        solveSquare(A.T * A, A.T * b);

      let singular = <1.0, 2.0; 2.0, 4.0>;
      let log = "";

      let x = try {
        leastSquares(singular, <1.0, 2.0>)
      } catch {
        e: SingularError => {
          log = log + "S:" + e.message;
          zeroVec(2)
        },
        e: MathError => {
          log = log + "M:" + e.message;
          zeroVec(2)
        }
      } finally {
        log = log + "|FIN";
      };

      // Catching built-in VM traps (MathError, BoundsError, ValueError)
      let divRes = try { 1 / 0 } catch { e: MathError => -1.0 };
      let idxRes = try { [10, 20][5] } catch { _: BoundsError => -2 };
      let opt: Int? = None;
      let optRes = try { opt.unwrap() } catch { _: ValueError => -3 };

      // Branch numeric coercion across try / catch (Int -> Complex)
      let z: Complex = try { 1 } catch { _ => 2i };
      let zRe = z.re;
    `);

    expect(vm.getGlobal("log")).toEqual({ kind: "String", value: "S:singular|FIN" });
    expect(vm.getGlobal("divRes")).toEqual({ kind: "Double", value: -1 });
    expect(vm.getGlobal("idxRes")).toEqual({ kind: "Int", value: -2 });
    expect(vm.getGlobal("optRes")).toEqual({ kind: "Int", value: -3 });
    expect(vm.getGlobal("zRe")).toEqual({ kind: "Double", value: 1 });
  });

  it("runs finally on return, break, continue, and uncaught rethrows", () => {
    const vm = runQED(`
      let trace = "";

      func earlyReturn(): Int {
        try {
          trace = trace + "T";
          return 42;
        } finally {
          trace = trace + "F";
        }
      }

      let r = earlyReturn();

      let loopVal = for i in [1 to 4] {
        try {
          if i == 2 { break i * 10; }
        } finally {
          trace = trace + i;
        }
      };

      let rethrown = try {
        try {
          throw ValueError("boom");
        } finally {
          trace = trace + "U";
        }
        0
      } catch {
        e: ValueError => 7
      };
    `);

    expect(vm.getGlobal("r")).toEqual({ kind: "Int", value: 42 });
    expect(vm.getGlobal("loopVal")).toEqual({ kind: "Int", value: 20 });
    expect(vm.getGlobal("rethrown")).toEqual({ kind: "Int", value: 7 });
    expect(vm.getGlobal("trace")).toEqual({ kind: "String", value: "TF12U" });
  });

  it("enforces static throws checking, LCA suggestions, override variance, and fatal VM guards", () => {
    // Missing throws on caller
    expect(analyze(`
      func risky(): Int throws MathError { throw MathError("bad"); }
      func caller(): Int => risky();
    `).ok).toBe(false);

    // Multiple error implementations suggest nearest common parent
    const lcaCheck = analyze(`
      trait CalcErr : Error {}
      struct DivErr : CalcErr { public const message: String = ""; }
      struct SingErr : CalcErr { public const message: String = ""; }
      func f(b: Boolean): Int {
        if b { throw DivErr(); }
        throw SingErr();
      }
  `);
    expect(lcaCheck.ok).toBe(false);
    expect(lcaCheck.diagnostics[0].message).toContain("throws CalcErr");

    // Trait implementation cannot widen throws
    expect(analyze(`
      trait A { func f(): Int; }
      struct B : A { func f(): Int throws MathError => 1; }
  `).ok).toBe(false);

    // Return inside finally rejected
    expect(analyze(`
      func f(): Int {
        try { 1 } finally { return 2; }
      }
    `).ok).toBe(false);

    // Top-level uncaught throw is allowed statically, caught as RuntimeError at runtime
    expect(() => runQED(`throw MathError("top");`)).toThrow(/Uncaught MathError: top/);

    // Infinite loop maxSteps stays uncatchable
    expect(() => runQED(`try { while true {} } catch { _ => {} };`)).toThrow(/exceeded limit/);
  });
});
