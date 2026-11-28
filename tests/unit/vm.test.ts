import { describe, it, expect } from "vitest";
import { analyze } from "../../src/core/analyzer.js";
import { Compiler } from "../../src/compiler/compiler.js";
import { disassembleChunk } from "../../src/vm/disassembler.js";
import { RuntimeError, VM } from "../../src/vm/vm.js";

function runQED(code: string) {
  const analysis = analyze(code);
  expect(analysis.diagnostics).toEqual([]);
  const proto = new Compiler().compileProgram(analysis.ast);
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
    const { vm, proto } = runQED(`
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

  it("supports io.println, string properties, reassignment, and disassembly", () => {
    const { output, proto } = runQED(`
      import "io";
      let x = 10;
      x = x + 32;
      println("answer = " + x.toString);
      println("  hello  ".trim.upper);
    `);

    expect(output).toEqual(["answer = 42", "HELLO"]);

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
