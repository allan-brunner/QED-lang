import { describe, expect, it } from "vitest";
import { analyze } from "../../src/core/analyzer.js";
import { Compiler } from "../../src/compiler/compiler.js";
import { VM } from "../../src/vm/vm.js";

function runQED(code: string, files: Record<string, string> = {}) {
    const analysis = analyze(code);
    expect(analysis.diagnostics).toEqual([]);
    const proto = new Compiler().compileProgram(analysis.ast, false, analysis);
    const vm = new VM({
        maxSteps: 200_000,
        readFile: (p) => files[p],
        writeFile: (p, content, append) => {
            files[p] = append ? `${files[p] ?? ""}${content}` : content;
        },
    });
    vm.run(proto);
    return { vm, files };
}

describe("Extended Stdlib (math, linalg, stats, random, io, methods)", () => {
    it("supports extended math & linalg functions", () => {
        const { vm } = runQED(`
      import "math";
      import "linalg";

      let h = hypot(3, 4);
      let l2 = log2(1024);
      let l3 = log(81, 3);
      let c = clamp(15, 0, 10);
      let s = sign(-42);
      let c52 = comb(5, 2);
      let p52 = perm(5, 2);
      let pr17 = isPrime(17);
      let pr18 = isPrime(18);
      let th = tanh(0.0);

      let grid = linspace(0, 1, 5);
      let D = diag(<2, 3, 4>);
      let O = outer(<1, 2>, <3, 4, 5>);
      let rkFull = rank(<1, 2; 3, 4>);
      let rkDef = rank(<1, 2, 3; 2, 4, 6; 0, 0, 0>);

      let g2 = grid[2];
      let d11 = D[1, 1];
      let o12 = O[1, 2];
    `);

        expect((vm.getGlobal("h") as any).value).toBeCloseTo(5, 10);
        expect((vm.getGlobal("l2") as any).value).toBeCloseTo(10, 10);
        expect((vm.getGlobal("l3") as any).value).toBeCloseTo(4, 10);
        expect((vm.getGlobal("c") as any).value).toBe(10);
        expect(vm.getGlobal("s")).toEqual({ kind: "Int", value: -1 });
        expect(vm.getGlobal("c52")).toEqual({ kind: "Int", value: 10 });
        expect(vm.getGlobal("p52")).toEqual({ kind: "Int", value: 20 });
        expect(vm.getGlobal("pr17")).toEqual({ kind: "Boolean", value: true });
        expect(vm.getGlobal("pr18")).toEqual({ kind: "Boolean", value: false });
        expect((vm.getGlobal("th") as any).value).toBeCloseTo(0, 10);
        expect((vm.getGlobal("g2") as any).value).toBeCloseTo(0.5, 10);
        expect((vm.getGlobal("d11") as any).value).toBe(3);
        expect((vm.getGlobal("o12") as any).value).toBe(10);
        expect(vm.getGlobal("rkFull")).toEqual({ kind: "Int", value: 2 });
        expect(vm.getGlobal("rkDef")).toEqual({ kind: "Int", value: 1 });
    });

    it("supports stats module and reproducible seeded random module", () => {
        const { vm } = runQED(`
      import "stats";
      import "random";

      let xs = <2.0, 4.0, 4.0, 4.0, 5.0, 5.0, 7.0, 9.0>;
      let mu = mean(xs);
      let med = median(xs);
      let vPop = variance(xs);
      let sd = stddev(xs);
      let q75 = quantile(<10, 20, 30, 40, 50>, 0.75);
      let rPerfect = corr(<1, 2, 3, 4>, <2, 4, 6, 8>);

      seed(12345);
      let a1 = rand();
      let i1 = randInt(1, 6);
      let n1 = randNormal(10.0, 2.0);
      let rv = randVec(4);

      // Re-seeding with the same seed reproduces identical values
      seed(12345);
      let a2 = rand();
      let i2 = randInt(1, 6);
      let sameSeq = (a1 == a2) && (i1 == i2) && (rv.length == 4);
    `);

        expect((vm.getGlobal("mu") as any).value).toBeCloseTo(5, 10);
        expect((vm.getGlobal("med") as any).value).toBeCloseTo(4.5, 10);
        expect((vm.getGlobal("vPop") as any).value).toBeCloseTo(4, 10);
        expect((vm.getGlobal("sd") as any).value).toBeCloseTo(2, 10);
        expect((vm.getGlobal("q75") as any).value).toBeCloseTo(40, 10);
        expect((vm.getGlobal("rPerfect") as any).value).toBeCloseTo(1, 10);
        expect(vm.getGlobal("sameSeq")).toEqual({ kind: "Boolean", value: true });
    });

    it("supports io writeFile/appendFile and new String, Vector, List, Set, Map methods", () => {
        const { vm, files } = runQED(`
      import "io";

      writeFile("out.txt", "line1\\n");
      appendFile("out.txt", "line2\\n");
      let lines = readLines("out.txt");

      let padded = "42".padLeft(5, "0") + "|" + "ha".repeat(3);
      let v = <2, 5, 3>;
      let vProd = v.prod;
      let vMin = v.min;
      let vMax = v.max;
      let vMean = v.mean;
      let vCnt = v.count(x => x >= 3);

      let xs = [10, 20, 30];
      xs.insert(1, 15);
      let removed = xs.removeAt(2);
      let joined = xs.take(3).join("-");
      let idx30 = xs.indexOf(30);
      let bigCnt = xs.count(x => x > 12);
      let dropped = xs.drop(1);
      xs.clear();
      let cleared = xs.isEmpty;
    `);

        expect(files["out.txt"]).toBe("line1\nline2\n");
        expect((vm.getGlobal("lines") as any).elements).toEqual([
            { kind: "String", value: "line1" },
            { kind: "String", value: "line2" },
        ]);
        expect(vm.getGlobal("padded")).toEqual({ kind: "String", value: "00042|hahaha" });
        expect(vm.getGlobal("vProd")).toEqual({ kind: "Int", value: 30 });
        expect(vm.getGlobal("vMin")).toEqual({ kind: "Int", value: 2 });
        expect(vm.getGlobal("vMax")).toEqual({ kind: "Int", value: 5 });
        expect((vm.getGlobal("vMean") as any).value).toBeCloseTo(10 / 3, 10);
        expect(vm.getGlobal("vCnt")).toEqual({ kind: "Int", value: 2 });
        expect(vm.getGlobal("removed")).toEqual({ kind: "Int", value: 20 });
        expect(vm.getGlobal("joined")).toEqual({ kind: "String", value: "10-15-30" });
        expect(vm.getGlobal("idx30")).toEqual({ kind: "Int", value: 2 });
        expect(vm.getGlobal("bigCnt")).toEqual({ kind: "Int", value: 2 });
        expect(vm.getGlobal("cleared")).toEqual({ kind: "Boolean", value: true });
        expect((vm.getGlobal("dropped") as any).elements).toEqual([
            { kind: "Int", value: 15 },
            { kind: "Int", value: 30 },
        ]);
    });
});