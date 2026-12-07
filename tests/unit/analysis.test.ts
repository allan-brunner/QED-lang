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
  const vm = new VM({ maxSteps: 500_000 });
  vm.run(proto);
  return vm;
}

describe("Built-in 'analysis' module", () => {
  it("supports composable deriv(deriv(f)), nthDeriv, diff, and built-in math functions", () => {
    const vm = runQED(`
      import "analysis";
      import "math";

      // Zero-annotation inline nesting: second derivative of x^2 + 3x + 1 is 2
      let d2 = deriv(deriv(x => x**2 + 3x + 1));
      let d2At5 = d2(5);

      // First-class variable reused for evaluation & higher derivatives (ready for plot!)
      const f = (x: Double) => x**4 + 2x**3 + x**2 + 3x + 1;
      const f1 = deriv(f);
      const f2 = deriv(f1);
      const f3 = deriv(f2);
      const f4 = nthDeriv(f, 4);

      let v1 = f1(1.2); // 4(1.2)^3 + 6(1.2)^2 + 2(1.2) + 3 = 20.952
      let v2 = f2(1.2); // 12(1.2)^2 + 12(1.2) + 2 = 33.68
      let v3 = f3(1.2); // 24(1.2) + 12 = 40.8
      let v4 = f4(1.2); // 24

      // Native functions & single-point diff + Fundamental Theorem of Calculus
      let dSin = deriv(sin)(0);           // cos(0) = 1
      let d2Sin = deriv(deriv(sin))(π/2); // -sin(pi/2) = -1
      let ptDiff = diff(x => x**3, 2);    // 12
      let ftc = integrate(f1, 0, 2);      // f(2) - f(0) = 43 - 1 = 42
    `);

    expect((vm.getGlobal("d2At5") as any).value).toBeCloseTo(2, 9);
    expect((vm.getGlobal("v1") as any).value).toBeCloseTo(20.952, 9);
    expect((vm.getGlobal("v2") as any).value).toBeCloseTo(33.68, 8);
    expect((vm.getGlobal("v3") as any).value).toBeCloseTo(40.8, 6);
    expect((vm.getGlobal("v4") as any).value).toBeCloseTo(24, 5);
    expect((vm.getGlobal("dSin") as any).value).toBeCloseTo(1, 10);
    expect((vm.getGlobal("d2Sin") as any).value).toBeCloseTo(-1, 9);
    expect((vm.getGlobal("ptDiff") as any).value).toBeCloseTo(12, 9);
    expect((vm.getGlobal("ftc") as any).value).toBeCloseTo(42, 8);
  });

  it("supports integrate, findZero, newton, and catches MathError cleanly", () => {
    const vm = runQED(`
      import "analysis";
      import "math";

      let areaSin = integrate(sin, 0, π);               // 2
      let areaRev = integrate(x => x**2, 3, 0);         // -9
      let sqrt2 = findZero(x => x**2 - 2, 0, 2);        // 1.41421356237...
      let dottie = newton(x => cos(x) - x, 1.0);        // 0.73908513321...

      // Finding critical point via findZero(deriv(f), ...)
      let minX = findZero(deriv(x => (x - 3)**2 + 5), 0, 10);

      // Bad bracket throws catchable MathError
      let badBracket = try {
        findZero(x => x**2 + 1, -2, 2)
      } catch {
        _: MathError => -999.0
      };
    `);

    expect((vm.getGlobal("areaSin") as any).value).toBeCloseTo(2, 10);
    expect((vm.getGlobal("areaRev") as any).value).toBeCloseTo(-9, 10);
    expect((vm.getGlobal("sqrt2") as any).value).toBeCloseTo(Math.SQRT2, 10);
    expect((vm.getGlobal("dottie") as any).value).toBeCloseTo(0.73908513321516, 10);
    expect((vm.getGlobal("minX") as any).value).toBeCloseTo(3, 9);
    expect((vm.getGlobal("badBracket") as any).value).toBe(-999);
  });

  it("supports grad, jacobian, and hessian for multivariable calculus", () => {
    const vm = runQED(`
      import "analysis";

      // f(x, y) = 3x / y^2 at (2, 3): df/dx = 3/9 = 1/3, df/dy = -6x / y^3 = -12/27 = -4/9
      let g = grad(v => 3 * v[0] / v[1]**2, <2.0, 3.0>);
      let gx = g[0];
      let gy = g[1];

      // F(x, y) = <x^2 * y, 5x + y^3> at (2, 3): J = <2xy, x^2; 5, 3y^2> = <12, 4; 5, 27>
      let J = jacobian(v => <v[0]**2 * v[1], 5 * v[0] + v[1]**3>, <2.0, 3.0>);
      let j00 = J[0, 0];
      let j01 = J[0, 1];
      let j10 = J[1, 0];
      let j11 = J[1, 1];

      // h(x, y) = x^3 + 2xy + y^2 at (1, 2): H = <6x, 2; 2, 2> = <6, 2; 2, 2>
      let H = hessian(v => v[0]**3 + 2 * v[0] * v[1] + v[1]**2, <1.0, 2.0>);
      let h00 = H[0, 0];
      let h01 = H[0, 1];
      let h10 = H[1, 0];
      let h11 = H[1, 1];
    `);

    expect((vm.getGlobal("gx") as any).value).toBeCloseTo(1 / 3, 9);
    expect((vm.getGlobal("gy") as any).value).toBeCloseTo(-4 / 9, 9);
    expect((vm.getGlobal("j00") as any).value).toBeCloseTo(12, 8);
    expect((vm.getGlobal("j01") as any).value).toBeCloseTo(4, 8);
    expect((vm.getGlobal("j10") as any).value).toBeCloseTo(5, 8);
    expect((vm.getGlobal("j11") as any).value).toBeCloseTo(27, 8);
    expect((vm.getGlobal("h00") as any).value).toBeCloseTo(6, 6);
    expect((vm.getGlobal("h01") as any).value).toBeCloseTo(2, 6);
    expect((vm.getGlobal("h10") as any).value).toBeCloseTo(2, 6);
    expect((vm.getGlobal("h11") as any).value).toBeCloseTo(2, 6);
  });

  it("solves linear and nonlinear R^n -> R^m systems (square, overdetermined, underdetermined)", () => {
    const vm = runQED(`
      import "linalg";
      import "analysis";

      // 1. Linear systems: square (2x2), overdetermined (3x2), underdetermined (1x2)
      let xSq = solve(<2.0, 1.0; 1.0, 3.0>, <5.0, 5.0>);             // <2, 1>
      let xOver = solve(<1.0, 0.0; 1.0, 1.0; 1.0, 2.0>, <1.0, 2.0, 4.0>); // line fit: y ≈ 0.8333 + 1.5x
      let xUnder = solve(<1.0, 1.0, 0.0; 1.0, -1.0, 1.0>, <4.0, 3.0>); // min-norm: <3, 1, 1>

      // 2. Nonlinear square (R^2 -> R^2): circle x^2+y^2=5 and hyperbola x*y=2
      let sqSol = solveSystem(v => <v[0]**2 + v[1]**2 - 5, v[0] * v[1] - 2>, <2.5, 0.5>);

      // 3. Nonlinear preimage F(x) = target (R^2 -> R^2)
      let preSol = solveSystem(v => <v[0] + v[1], v[0]**2 - v[1]>, <3.0, 3.0>, <1.0, 1.0>);

      // 4. Nonlinear underdetermined (R^3 -> R^2): sphere & plane
      let underSol = solveSystem(
        v => <v[0]**2 + v[1]**2 + v[2]**2 - 9, v[0] + v[1] + v[2] - 3>,
        <2.0, 1.0, 0.0>
      );
      let underRes1 = underSol[0]**2 + underSol[1]**2 + underSol[2]**2;
      let underRes2 = underSol[0] + underSol[1] + underSol[2];

      // 5. Overdetermined (R^1 -> R^3): inconsistent -> solveSystem throws, leastSquares fits mean
      let threwOnInconsistent = try {
        solveSystem(v => <v[0] - 1, v[0] - 2, v[0] - 3>, <0.0>);
        false
      } catch {
        _: MathError => true
      };

      // Nonlinear curve fit (R^2 -> R^4): fit a * x^b to (1,2), (2,8), (3,18), (4,32) -> a=2, b=2
      let fit = leastSquares(
        p => <p[0] * 1**p[1] - 2, p[0] * 2**p[1] - 8, p[0] * 3**p[1] - 18, p[0] * 4**p[1] - 32>,
        <1.0, 1.5>
      );

      let sq0 = sqSol[0];       let sq1 = sqSol[1];
      let pre0 = preSol[0];     let pre1 = preSol[1];
      let ls0 = xOver[0];       let ls1 = xOver[1];
      let u0 = xUnder[0];       let u1 = xUnder[1];       let u2 = xUnder[2];
      let fitA = fit[0];        let fitB = fit[1];
    `);

    expect((vm.getGlobal("sq0") as any).value).toBeCloseTo(2, 9);
    expect((vm.getGlobal("sq1") as any).value).toBeCloseTo(1, 9);
    expect((vm.getGlobal("pre0") as any).value).toBeCloseTo(2, 9);
    expect((vm.getGlobal("pre1") as any).value).toBeCloseTo(1, 9);
    expect((vm.getGlobal("underRes1") as any).value).toBeCloseTo(9, 8);
    expect((vm.getGlobal("underRes2") as any).value).toBeCloseTo(3, 8);
    expect(vm.getGlobal("threwOnInconsistent")).toEqual({ kind: "Boolean", value: true });
    expect((vm.getGlobal("ls0") as any).value).toBeCloseTo(5 / 6, 9);
    expect((vm.getGlobal("ls1") as any).value).toBeCloseTo(1.5, 9);
    expect((vm.getGlobal("u0") as any).value).toBeCloseTo(3, 9);
    expect((vm.getGlobal("u1") as any).value).toBeCloseTo(1, 9);
    expect((vm.getGlobal("u2") as any).value).toBeCloseTo(1, 9);
    expect((vm.getGlobal("fitA") as any).value).toBeCloseTo(2, 8);
    expect((vm.getGlobal("fitB") as any).value).toBeCloseTo(2, 8);
  });
});
