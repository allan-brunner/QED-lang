import { describe, expect, it } from "vitest";
import { getCompletions, getHover } from "../../src/core/intellisense.js";

describe("QED Language Service (Doc Comments, Hover & Completions)", () => {
  it("resolves /// doc comments and signatures on hover for variables, functions, classes, and builtins", () => {
    const code = [
      `import "linalg";`,
      `/// Unit identity matrix.`,
      `const I = identity(3);`,
      `/// A 2D point.`,
      `class Point {`,
      `  /// Horizontal coordinate.`,
      `  let x: Double = 0.0;`,
      `  /// Distance from origin.`,
      `  func dist(): Double => this.x.abs;`,
      `}`,
      `let p = Point();`,
      `let d = p.dist();`,
      `let detI = I.det;`,
    ].join("\n");

    const hConst = getHover(code, 3, 7); // `I`
    expect(hConst?.signature).toBe("const I: Matrix<Double>");
    expect(hConst?.doc).toBe("Unit identity matrix.");

    const hBuiltinFn = getHover(code, 3, 12); // `identity`
    expect(hBuiltinFn?.kind).toBe("function");
    expect(hBuiltinFn?.doc).toContain("identity matrix");

    const hClass = getHover(code, 11, 10); // `Point` in `Point()`
    expect(hClass?.doc).toBe("A 2D point.");

    const hMethod = getHover(code, 12, 12); // `dist` in `p.dist()`
    expect(hMethod?.kind).toBe("method");
    expect(hMethod?.signature).toContain("Point.dist()");
    expect(hMethod?.doc).toBe("Distance from origin.");

    const hMatrixProp = getHover(code, 13, 15); // `det` in `I.det`
    expect(hMatrixProp?.kind).toBe("property");
    expect(hMatrixProp?.doc).toContain("Determinant");
  });

  it("provides dot completions for Matrix, custom classes, and super on incomplete lines", () => {
    const code = [
      `import "linalg";`,
      `class Base {`,
      `  /// Base greeting.`,
      `  func greet(): String => "hi";`,
      `}`,
      `class Child inherits Base {`,
      `  let label: String = "ok";`,
      `  func test(): String {`,
      `    let m = identity(2);`,
      `    m.`,
      `  }`,
      `}`,
    ].join("\n");

    const matComp = getCompletions(code, 10, 7); // right after `m.`
    expect(matComp.triggerKind).toBe("member");
    const matLabels = matComp.items.map((i) => i.label);
    expect(matLabels).toEqual(expect.arrayContaining(["rows", "cols", "T", "det", "inv", "trace", "toString"]));

    const superCode = code.replace("    m.", "    super.gr");
    const superComp = getCompletions(superCode, 10, 13); // after `super.gr`
    expect(superComp.triggerKind).toBe("member");
    expect(superComp.items[0]?.label).toBe("greet");
    expect(superComp.items[0]?.doc).toBe("Base greeting.");
  });

  it("provides lexical local completions, type completions, and import completions", () => {
    const scopeCode = [
      `import "math";`,
      `func compute(alpha: Double): Double {`,
      `  let localRate = 2.0;`,
      `  al`,
      `}`,
    ].join("\n");

    const idComp = getCompletions(scopeCode, 4, 5); // after `al`
    expect(idComp.triggerKind).toBe("identifier");
    expect(idComp.items.some((i) => i.label === "alpha" && i.detail === "Double")).toBe(true);

    const typeCode = `func run(): Vo`;
    const typeComp = getCompletions(typeCode, 1, 15);
    expect(typeComp.triggerKind).toBe("type");
    expect(typeComp.items.some((i) => i.label === "Void")).toBe(true);

    const varTypeCode = `let x: Vo`;
    const varTypeComp = getCompletions(varTypeCode, 1, 10);
    expect(varTypeComp.triggerKind).toBe("type");
    expect(varTypeComp.items.some((i) => i.label === "Void")).toBe(false);

    const impComp = getCompletions(`import "li`, 1, 11, {
      file: "main.qed",
      availableFiles: ["main.qed", "lib_vec.qed"],
    });
    expect(impComp.triggerKind).toBe("import");
    expect(impComp.items.map((i) => i.label)).toEqual(expect.arrayContaining(["linalg", "lib_vec"]));
  });
});
