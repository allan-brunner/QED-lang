import { describe, expect, it } from "vitest";
import { analyze } from "../../src/core/analyzer.js";
import { Compiler } from "../../src/compiler/compiler.js";
import { VM } from "../../src/vm/vm.js";

function runQED(code: string, files: Record<string, string> = {}) {
  const analysis = analyze(code);
  expect(analysis.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const proto = new Compiler().compileProgram(analysis.ast, false, analysis);
  const output: string[] = [];
  const vm = new VM({
    maxSteps: 200_000,
    stdout: (line) => output.push(line.replace(/\n$/, "")),
    readFile: (p) => files[p],
    writeFile: (p, content, append) => {
      files[p] = append ? `${files[p] ?? ""}${content}` : content;
    },
  });
  vm.run(proto);
  return { vm, files, output };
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

  it("supports abs, sqrt, radians, degrees, and typed min/max overloads in math", () => {
    const { output } = runQED(`
      import "io";
      import "math";

      let iAbs: Int = abs(-7);
      let bAbs: BigInt = abs(-5000000000);
      let cAbs: Double = abs(3 + 4i);
      let rSqrt: Double = sqrt(16.0);
      let cSqrt: Complex = sqrt(-4 + 0i);
      let iMin: Int = min(9, 4);
      let iMax: Int = max(-2, 5);
      let dMin: Double = min(3, 2.5);

      println("\${iAbs} \${bAbs} \${cAbs} \${rSqrt} \${cSqrt}");
      println("\${iMin} \${iMax} \${dMin}");
      println("\${radians(180.0) ~= π} \${degrees(π / 2.0) ~= 90.0}");

      // Works as first-class callbacks
      let mapped = [-3, 4, -5].map(abs);
      let roots = try { [1.0, 4.0, 9.0].map(sqrt) } catch { _: MathError => [] };
      println("\${mapped} \${roots}");
    `);

    expect(output).toEqual([
      "7 5000000000 5 4 2i",
      "4 5 2.5",
      "true true",
      "[3, 4, 5] [1, 2, 3]",
    ]);
  });

  it("supports sum, prod, mean, min, and max on Lists including empty typed lists", () => {
    const { output } = runQED(`
      import "io";

      let ints = [2, 3, 4];
      println("\${ints.sum} \${ints.prod} \${ints.mean} \${ints.min ?? -1} \${ints.max ?? -1}");

      let emptyInt: List<Int> = [];
      let emptyBig: List<BigInt> = [];
      let emptyC: List<Complex> = [];
      let sI: Int = emptyInt.sum;
      let pI: Int = emptyInt.prod;
      let sB: BigInt = emptyBig.sum;
      let pB: BigInt = emptyBig.prod;
      let pC: Complex = emptyC.prod;
      println("\${sI} \${pI} \${sB} \${pB} \${pC}");

      // Emptying a list preserves elemKind; mean on empty throws MathError
      let cleared = [10, 20];
      cleared.clear();
      let cs: Int = cleared.sum;
      let cm = try { cleared.mean } catch { _: MathError => -1.0 };
      println("\${cs} \${cm} \${cleared.min ?? -9}");

      // Ordered non-numeric min/max
      let words = ["zeta", "alpha", "mu"];
      let noWords: List<String> = [];
      println("\${words.min ?? ""} \${words.max ?? ""} \${noWords.min ?? "empty"}");
    `);

    expect(output).toEqual([
      "9 24 3 2 4",
      "0 1 0 1 1",
      "0 -1 -9",
      "alpha zeta empty",
    ]);
  });

  it("maintains ring-buffer wrap-around, growth, indexing, and value semantics in O(1) Deque", () => {
    const { output } = runQED(`
      import "io";

      let d: Deque<Int> = Deque();
      // Interleave front/back pushes & pops to exercise wrap-around and resizing past capacity 8
      for i in [0 until 20] {
        d.pushBack(i);
      }
      let firstFive: List<Int> = [];
      for _ in [0 until 5] {
        firstFive.push(d.popFront() ?? -1);
      }
      for i in [100 until 106] {
        d.pushFront(i);
      }

      // Value semantics: copy must not alias mutations
      let copy = d;
      copy.popBack();
      copy[0] = 999;

      println("\${firstFive}");
      println("len=\${d.length} copyLen=\${copy.length} front=\${d.front ?? -1} back=\${d.back ?? -1}");
      println("d0=\${d[0]} copy0=\${copy[0]} has10=\${10 in d} has0=\${0 in d}");

      let sum = 0;
      for x in d { sum += x; }
      println("sum=\${sum}");
    `);

    expect(output).toEqual([
      "[0, 1, 2, 3, 4]",
      "len=21 copyLen=20 front=105 back=19",
      "d0=105 copy0=999 has10=true has0=false",
      "sum=795",
    ]);
  });
});
