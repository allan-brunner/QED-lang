import { describe, expect, it } from "vitest";
import { analyze } from "../../src/core/analyzer.js";
import { getCompletions, getHover } from "../../src/core/intellisense.js";
import { Compiler } from "../../src/compiler/compiler.js";
import { VM } from "../../src/vm/vm.js";

function runQED(code: string) {
    const analysis = analyze(code);
    expect(analysis.diagnostics).toEqual([]);
    const proto = new Compiler().compileProgram(analysis.ast, false, analysis);
    const vm = new VM({ maxSteps: 300_000 });
    vm.run(proto);
    return { vm, analysis };
}

describe("Tuples, String Interpolation & Tuple-Powered Stdlib", () => {
    it("supports tuple literals, chained .0.1 access, mutation, inout, destructuring, for, match & ordering", () => {
        const { vm } = runQED(`
      func swap(inout a: Int, inout b: Int): Void {
        let t = a; a = b; b = t;
      }

      let nested = ((1, 2), (3, 4));
      let chained = nested.0.1;               // 2
      nested.1.0 = 30;
      swap(inout nested.0.0, inout nested.1.1);

      // Value semantics: copying a tuple clones its elements
      let copy = nested;
      copy.0.1 = 999;
      let originalPreserved = nested.0.0 == 4;

      // Destructuring in let/const with type widening & wildcards
      const (x, (y, _)): (Double, (Int, String)) = (5, (10, "skip"));
      let (a, b) = (1, 2);
      a += 10;

      // Match with tuple patterns & guards
      func quadrant(p: (Double, Double)): String => match p {
        (0.0, 0.0) => "origin",
        (px, py) if px > 0 && py > 0 => "Q1",
        (px, _) if px < 0 => "left",
        (_, _) => "other",
      };
      let q1 = quadrant((3.0, 4.0));
      let q0 = quadrant((0.0, 0.0));

      // Lexicographical ordering, Heap<(Int, String)>, and Map keys
      let cmp = (1, "b") > (1, "a") && (1, "z") < (2, "a");
      let pq: Heap<(Int, String)> = Heap([(3, "c"), (1, "b"), (1, "a")]);
      let firstPop = pq.pop().unwrap();
      let grid = {(0, 0): "start", (1, 2): "goal"};
      let cell = grid[(1, 2)];

      // For-loop tuple destructuring
      let pairs = [(2, 3), (4, 5)];
      let dotSum = 0;
      for (u, v) in pairs {
        dotSum += u * v;
      }
    `);

        expect(vm.getGlobal("chained")).toEqual({ kind: "Int", value: 2 });
        expect(vm.getGlobal("originalPreserved")).toEqual({ kind: "Boolean", value: true });
        expect(vm.getGlobal("x")).toEqual({ kind: "Double", value: 5 });
        expect(vm.getGlobal("y")).toEqual({ kind: "Int", value: 10 });
        expect(vm.getGlobal("a")).toEqual({ kind: "Int", value: 11 });
        expect(vm.getGlobal("q1")).toEqual({ kind: "String", value: "Q1" });
        expect(vm.getGlobal("q0")).toEqual({ kind: "String", value: "origin" });
        expect(vm.getGlobal("cmp")).toEqual({ kind: "Boolean", value: true });
        expect(vm.getGlobal("firstPop")).toEqual({
            kind: "Tuple",
            elements: [{ kind: "Int", value: 1 }, { kind: "String", value: "a" }],
        });
        expect(vm.getGlobal("cell")).toEqual({ kind: "String", value: "goal" });
        expect(vm.getGlobal("dotSum")).toEqual({ kind: "Int", value: 26 });
    });

    it("evaluates string interpolation with expressions, nested strings/interpolations, and \\$ escaping", () => {
        const { vm } = runQED(`
      const name = "QED";
      let x = 3;
      let y = 4;
      let basic = "Hello \${name}: \${x} + \${y} = \${x + y}";
      let pure = "\${(x, y)}";
      let adjacent = "\${x}\${y}";
      let nested = "sign=\${x > 0 ? "pos(\${x})" : "neg"}";
      let withBlock = "val=\${{ let t = x * 2; t + 1 }}";
      let escaped = "raw \\\${x} and $100";
    `);

        expect(vm.getGlobal("basic")).toEqual({ kind: "String", value: "Hello QED: 3 + 4 = 7" });
        expect(vm.getGlobal("pure")).toEqual({ kind: "String", value: "(3, 4)" });
        expect(vm.getGlobal("adjacent")).toEqual({ kind: "String", value: "34" });
        expect(vm.getGlobal("nested")).toEqual({ kind: "String", value: "sign=pos(3)" });
        expect(vm.getGlobal("withBlock")).toEqual({ kind: "String", value: "val=7" });
        expect(vm.getGlobal("escaped")).toEqual({ kind: "String", value: "raw ${x} and $100" });
    });

    it("executes tuple-powered stdlib: divmod, lu, qr, Map.entries, enumerate, zip, and unzip", () => {
        const { vm } = runQED(`
      import "math";
      import "linalg";

      let (q, r) = divmod(17, 5);
      let (bq, br) = divmod(100000000000000000000, 7);

      // LU decomposition: P * A ~= L * U
      const A = <0.0, 2.0, 1.0; 1.0, -2.0, -3.0; -1.0, 1.0, 2.0>;
      let (P, L, U) = lu(A);
      let luOk = (P * A) ~= (L * U);

      // QR decomposition on a tall 3x2 matrix: Q * R ~= B and Q.T * Q ~= I_2
      const B = <1.0, 2.0; 3.0, 4.0; 5.0, 6.0>;
      let (Q, R) = qr(B);
      let qrRecon = (Q * R) ~= B;
      let qrOrtho = (Q.T * Q) ~= identity(2);

      // Map.entries, enumerate, zip (List + Vector), unzip
      let m = {"a": 1, "b": 2};
      let entrySummary = "";
      for (k, v) in m.entries {
        entrySummary += "\${k}=\${v};";
      }

      let labels = ["x", "y", "z"];
      let scores = <10.0, 20.0>;
      let zipped = labels.zip(scores);        // [("x", 10.0), ("y", 20.0)]
      let (zs1, zs2) = zipped.unzip();
      let zipLen = zipped.length;
      let unzippedOk = zs1 == ["x", "y"] && zs2 == [10.0, 20.0];

      let idxSum = 0;
      for (i, val) in scores.enumerate() {
        idxSum += i * val.toInt;              // 0*10 + 1*20 = 20
      }
    `);

        expect(vm.getGlobal("q")).toEqual({ kind: "Int", value: 3 });
        expect(vm.getGlobal("r")).toEqual({ kind: "Int", value: 2 });
        expect(vm.getGlobal("br")).toEqual({ kind: "BigInt", value: 2n });
        expect(vm.getGlobal("luOk")).toEqual({ kind: "Boolean", value: true });
        expect(vm.getGlobal("qrRecon")).toEqual({ kind: "Boolean", value: true });
        expect(vm.getGlobal("qrOrtho")).toEqual({ kind: "Boolean", value: true });
        expect(vm.getGlobal("entrySummary")).toEqual({ kind: "String", value: "a=1;b=2;" });
        expect(vm.getGlobal("zipLen")).toEqual({ kind: "Int", value: 2 });
        expect(vm.getGlobal("unzippedOk")).toEqual({ kind: "Boolean", value: true });
        expect(vm.getGlobal("idxSum")).toEqual({ kind: "Int", value: 20 });
    });

    it("reports type errors and provides IntelliSense hover/completions for tuples and interpolations", () => {
        expect(analyze(`let (a, b) = 42;`).diagnostics[0].message).toMatch(/Cannot destructure non-tuple/);
        expect(analyze(`let t = (1, 2); let x = t.2;`).diagnostics[0].message).toMatch(/out of bounds/);
        expect(analyze(`const t = (1, 2); t.0 = 9;`).diagnostics[0].message).toMatch(/immutable constant/);
        expect(analyze(`let s = "\${}";`).diagnostics[0].message).toMatch(/Empty interpolation/);
        expect(analyze(`func f(): Void {} let s = "\${f()}";`).diagnostics[0].message).toMatch(/Cannot interpolate expression of type 'Void'/);

        const code = `let count = 7;\nlet msg = "n=\${count}";`;
        const h = getHover(code, 2, 17); // `count` inside `${count}`
        expect(h?.signature).toBe("let count: Int");

        const comp = getCompletions(`let pair = (1, "hi");\npair.`, 2, 6);
        expect(comp.items.map((i) => i.label)).toEqual(expect.arrayContaining(["0", "1", "length"]));
    });
});