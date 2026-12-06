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

  it("filters member and super completions by visibility and shows modifiers on hover", () => {
    const base = [
      `class Base {`,
      `  /// Secret value.`,
      `  private let secret: Int = 1;`,
      `  protected let shared: Int = 2;`,
      `  let open: Int = 3;`,
      `  private func hidden(): Int => this.secret;`,
      `  protected func helper(): Int => this.shared;`,
      `  func pub(): Int => this.open;`,
      `  func insideBase(): Int {`,
      `    this.secret`,
      `  }`,
      `}`,
      `class Sub inherits Base {`,
      `  func insideSub(): Int {`,
      `    this.shared`,
      `  }`,
      `  func callSuper(): Int {`,
      `    super.helper()`,
      `  }`,
      `}`,
      `let s = Sub();`,
      `let v = s.open;`,
    ].join("\n");

    // Hover preserves doc comments and non-default visibility
    const hSecret = getHover(base, 10, 10);
    expect(hSecret?.signature).toBe("private let Base.secret: Int");
    expect(hSecret?.doc).toBe("Secret value.");

    // Inside Base: sees private, protected, and public
    const inBase = getCompletions(base.replace("    this.secret", "    this."), 10, 10);
    expect(inBase.items.map((i) => i.label)).toEqual(
      expect.arrayContaining(["secret", "shared", "open", "hidden", "helper", "pub"])
    );

    // Inside Sub: sees protected and public, hides parent's private
    const inSub = getCompletions(base.replace("    this.shared", "    this."), 15, 10);
    const subLabels = inSub.items.map((i) => i.label);
    expect(subLabels).toEqual(expect.arrayContaining(["shared", "open", "helper", "pub"]));
    expect(subLabels).not.toContain("secret");
    expect(subLabels).not.toContain("hidden");

    // super. inside Sub: sees protected and public methods, hides private
    const onSuper = getCompletions(base.replace("    super.helper()", "    super."), 18, 11);
    const superLabels = onSuper.items.map((i) => i.label);
    expect(superLabels).toEqual(expect.arrayContaining(["helper", "pub"]));
    expect(superLabels).not.toContain("hidden");

    // Outside classes: only public
    const external = getCompletions(base.replace("let v = s.open;", "s."), 22, 3);
    const extLabels = external.items.map((i) => i.label);
    expect(extLabels).toEqual(expect.arrayContaining(["open", "pub"]));
    expect(extLabels).not.toContain("secret");
    expect(extLabels).not.toContain("shared");
    expect(extLabels).not.toContain("hidden");
    expect(extLabels).not.toContain("helper");
  });
});
