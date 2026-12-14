import { describe, expect, it } from "vitest";
import { analyze } from "../../src/core/analyzer.js";
import { getCompletions, findHover, getHover } from "../../src/core/intellisense.js";
import { createModuleLoader } from "../../src/core/modules.js";

describe("QED Language Service (Doc Comments, Hover & Completions)", () => {
  it("resolves /// doc comments and signatures on hover for variables, functions, structs, and builtins", () => {
    const code = [
      `import "linalg";`,
      `/// Unit identity matrix.`,
      `const I = identity(3);`,
      `/// A 2D point.`,
      `struct Point {`,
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

    const hStruct = getHover(code, 11, 10); // `Point` in `Point()`
    expect(hStruct?.doc).toBe("A 2D point.");

    const hMethod = getHover(code, 12, 12); // `dist` in `p.dist()`
    expect(hMethod?.kind).toBe("method");
    expect(hMethod?.signature).toContain("Point.dist()");
    expect(hMethod?.doc).toBe("Distance from origin.");

    const hMatrixProp = getHover(code, 13, 15); // `det` in `I.det`
    expect(hMatrixProp?.kind).toBe("property");
    expect(hMatrixProp?.doc).toContain("Determinant");
  });

  it("provides dot completions for Matrix, traits, and static struct members on incomplete lines", () => {
    const code = [
      `import "linalg";`,
      `trait Base {`,
      `  /// Base greeting.`,
      `  func greet(): String;`,
      `}`,
      `struct Child : Base {`,
      `  let label: String = "ok";`,
      `  /// Creates a default Child.`,
      `  static func make(): Child => Child();`,
      `  func greet(): String => "hi";`,
      `  func test(b: Base): String {`,
      `    let m = identity(2);`,
      `    m.`,
      `  }`,
      `}`,
    ].join("\n");

    const matComp = getCompletions(code, 13, 7); // right after `m.`
    expect(matComp.triggerKind).toBe("member");
    const matLabels = matComp.items.map((i) => i.label);
    expect(matLabels).toEqual(expect.arrayContaining(["rows", "cols", "T", "det", "inv", "trace", "toString"]));

    const traitCode = code.replace("    m.", "    b.gr");
    const traitComp = getCompletions(traitCode, 13, 9); // after `b.gr`
    expect(traitComp.triggerKind).toBe("member");
    expect(traitComp.items[0]?.label).toBe("greet");
    expect(traitComp.items[0]?.doc).toBe("Base greeting.");

    const staticCode = code.replace("    m.", "    Child.ma");
    const staticComp = getCompletions(staticCode, 13, 13); // after `Child.ma`
    expect(staticComp.triggerKind).toBe("member");
    expect(staticComp.items[0]?.label).toBe("make");
    expect(staticComp.items[0]?.doc).toBe("Creates a default Child.");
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

  it("filters instance and static completions by visibility and shows modifiers on hover", () => {
    const base = [
      `struct Box {`,
      `  /// Secret value.`,
      `  private let secret: Int = 1;`,
      `  public private(set) let shared: Int = 2;`,
      `  let open: Int = 3;`,
      `  /// Default box.`,
      `  public static const zero: Box = Box();`,
      `  private static const secretStatic: Int = 99;`,
      `  private func hidden(): Int => this.secret;`,
      `  func pub(): Int => this.open;`,
      `  func insideBox(): Int {`,
      `    this.secret`,
      `  }`,
      `  func insideStatic(): Int {`,
      `    Box.secretStatic`,
      `  }`,
      `}`,
      `let b = Box();`,
      `let v = b.open;`,
      `let z = Box.zero;`,
    ].join("\n");

    // Hover preserves doc comments and non-default visibility
    const hSecret = getHover(base, 12, 10);
    expect(hSecret?.signature).toBe("private let Box.secret: Int");
    expect(hSecret?.doc).toBe("Secret value.");

    // Inside Box: sees private, private(set), and public instance members
    const inBox = getCompletions(base.replace("    this.secret", "    this."), 12, 10);
    expect(inBox.items.map((i) => i.label)).toEqual(
      expect.arrayContaining(["secret", "shared", "open", "hidden", "pub"])
    );

    // Inside Box on static access: sees both public and private static members
    const inBoxStatic = getCompletions(base.replace("    Box.secretStatic", "    Box."), 15, 9);
    expect(inBoxStatic.items.map((i) => i.label)).toEqual(
      expect.arrayContaining(["zero", "secretStatic"])
    );

    // Outside Box on instance: sees public & private(set), hides private
    const external = getCompletions(base.replace("let v = b.open;", "b."), 19, 3);
    const extLabels = external.items.map((i) => i.label);
    expect(extLabels).toEqual(expect.arrayContaining(["shared", "open", "pub"]));
    expect(extLabels).not.toContain("secret");
    expect(extLabels).not.toContain("hidden");

    // Outside Box on static access: sees public static, hides private static
    const extStatic = getCompletions(base.replace("let z = Box.zero;", "Box."), 20, 5);
    const extStaticLabels = extStatic.items.map((i) => i.label);
    expect(extStaticLabels).toContain("zero");
    expect(extStaticLabels).not.toContain("secretStatic");
  });

  it("provides hover docs and member/variant completions for enums", () => {
    const code = [
      `/// Cardinal directions.`,
      `enum Direction {`,
      `  /// Heading north.`,
      `  North,`,
      `  South,`,
      `  /// Default direction.`,
      `  public static const origin: Direction = Direction.North;`,
      `  private static const secret: Int = 7;`,
      `  /// Short label.`,
      `  func label(): String => this.toString;`,
      `  private func helper(): Int => 1;`,
      `  func inside(): Int {`,
      `    Direction.secret`,
      `  }`,
      `}`,
      `enum Expr {`,
      `  Zero,`,
      `  /// Numeric constant.`,
      `  Lit { value: Double },`,
      `}`,
      `let d: Direction = Direction.North;`,
      `let e = Expr.Lit { value: 2.5 };`,
      `let s = d.label();`,
    ].join("\n");

    // Hover on enum type, unit variant, payload variant, and instance method
    const hEnum = getHover(code, 21, 10);
    expect(hEnum?.kind).toBe("enum");
    expect(hEnum?.signature).toBe("enum Direction");
    expect(hEnum?.doc).toBe("Cardinal directions.");

    const hUnitVar = getHover(code, 21, 31);
    expect(hUnitVar?.signature).toBe("Direction.North");
    expect(hUnitVar?.doc).toBe("Heading north.");

    const hPayloadVar = getHover(code, 22, 14);
    expect(hPayloadVar?.signature).toBe("Expr.Lit");
    expect(hPayloadVar?.doc).toBe("Numeric constant.");

    const hMethod = getHover(code, 23, 12);
    expect(hMethod?.kind).toBe("method");
    expect(hMethod?.doc).toBe("Short label.");

    // External EnumName. completions: variants + public statics, hides private statics
    const extEnum = getCompletions(code.replace("let d: Direction = Direction.North;", "Direction."), 21, 11);
    expect(extEnum.triggerKind).toBe("member");
    const extEnumLabels = extEnum.items.map((i) => i.label);
    expect(extEnumLabels).toEqual(expect.arrayContaining(["North", "South", "origin"]));
    expect(extEnumLabels).not.toContain("secret");

    // Payload variant detail displays named fields
    const exprComp = getCompletions(code.replace("let e = Expr.Lit { value: 2.5 };", "Expr."), 22, 6);
    expect(exprComp.items.find((i) => i.label === "Lit")?.detail).toBe("{ value: Double }");

    // Inside enum: sees private static members too
    const insideEnum = getCompletions(code.replace("    Direction.secret", "    Direction."), 13, 15);
    expect(insideEnum.items.map((i) => i.label)).toEqual(
      expect.arrayContaining(["North", "South", "origin", "secret"])
    );

    // Instance completions on enum value: public methods only
    const instComp = getCompletions(code.replace("let s = d.label();", "d."), 23, 3);
    const instLabels = instComp.items.map((i) => i.label);
    expect(instLabels).toContain("label");
    expect(instLabels).not.toContain("helper");
  });

  it("provides enum/variant completions inside enum methods, survives errors, and completes inside ${...}", () => {
    const enumCode = [
      `enum Expr {`,
      `  Lit { val: Double },`,
      `  Add { left: Expr, right: Expr },`,
      `  func eval(): Double => match this {`,
      `    Expr.`,
      `  };`,
      `}`,
    ].join("\n");

    const variantComp = getCompletions(enumCode, 5, 10); // after `Expr.`
    expect(variantComp.items.map((i) => i.label)).toEqual(expect.arrayContaining(["Lit", "Add"]));

    const patComp = getCompletions(enumCode.replace("    Expr.", "    "), 5, 5);
    expect(patComp.items.map((i) => i.label)).toEqual(expect.arrayContaining(["Expr.Lit", "Expr.Add", "Expr", "_"]));

    const retTypeComp = getCompletions(
      `enum Expr {\n  Lit { val: Double },\n  func clone(): Ex\n}`,
      3,
      19
    );
    expect(retTypeComp.items.map((i) => i.label)).toContain("Expr");

    const brokenCode = [
      `struct Vec2 { public let x: Double = 1.0; public let y: Double = 2.0; }`,
      `func demo(v: Vec2): Double {`,
      `  let broken = unknownFn();`,
      `  v.`,
      `  let later = 42;`,
      `  return v.x;`,
      `}`,
    ].join("\n");

    const memberComp = getCompletions(brokenCode, 4, 5); // after `v.`
    expect(memberComp.items.map((i) => i.label)).toEqual(expect.arrayContaining(["x", "y"]));

    const initCode = [
      `struct Point {`,
      `  public let x: Double;`,
      `  public let y: Double;`,
      `  func init(x: Double) {`,
      `    this.`,
      `  }`,
      `}`,
    ].join("\n");
    const initComp = getCompletions(initCode, 5, 10);
    expect(initComp.items.map((i) => i.label)).toEqual(expect.arrayContaining(["x", "y"]));

    const interpCode = `let p = (10, "hi");\nlet msg = "first=\${p.}";`;
    const interpComp = getCompletions(interpCode, 2, 22); // after `p.` inside `${p.}`
    expect(interpComp.items.map((i) => i.label)).toEqual(expect.arrayContaining(["0", "1", "length"]));
  });

  it("resolves hover types for pattern-bound variables, narrowed 'as' bindings, and enum fields", () => {
    const code = [
      `trait Item { func getValue: Int; }`,
      `struct Object2 : Item {`,
      `  public const v: Int;`,
      `  func init(v: Int) { this.v = v; }`,
      `  func getValue: Int => this.v;`,
      `}`,
      `struct Object1 {`,
      `  public const sub02: Item;`,
      `  func init(sub02: Item) { this.sub02 = sub02; }`,
      `}`,
      `let o = Object1(Object2(7));`,
      `let res = match o {`,
      `  Object1 { sub02 as s: Object2 } => s.getValue,`,
      `  Object1 { sub02 } => sub02.getValue,`,
      `};`,
    ].join("\n");

    // Hover on narrowed binding `s` in pattern and inside arm body
    const hAlias = getHover(code, 13, 22);
    expect(hAlias?.signature).toBe("const s: Object2");

    const hBodyUse = getHover(code, 13, 38);
    expect(hBodyUse?.signature).toBe("const s: Object2");

    // Hover on shorthand bound variable `sub02` in arm body
    const hShorthandUse = getHover(code, 14, 24);
    expect(hShorthandUse?.signature).toBe("const sub02: Item");
  });

  it("displays 'inout' modifiers on parameter and function hover signatures", () => {
    const code = [
      `/// Swaps two integers.`,
      `func swap(inout a: Int, inout b: Int): Void {`,
      `  let t = a; a = b; b = t;`,
      `}`,
      `let x = 1; let y = 2;`,
      `swap(inout x, inout y);`,
    ].join("\n");

    const hParam = getHover(code, 2, 17); // `a` in param list
    expect(hParam?.signature).toBe("inout a: Int");

    const hCall = getHover(code, 6, 2); // `swap` at call site
    expect(hCall?.signature).toBe("func swap(inout Int, inout Int): Void");
    expect(hCall?.doc).toBe("Swaps two integers.");
  });

  it("hides internal op$ names from static completions and shows operator hover docs", () => {
    const code = [
      `struct Num {`,
      `  public const v: Int;`,
      `  public static const zero: Num = Num(0);`,
      `  func init(v: Int) { this.v = v; }`,
      `  /// Adds two Nums.`,
      `  static func +(a: Num, b: Num): Num => Num(a.v + b.v);`,
      `}`,
      `let a = Num(1);`,
      `let b = Num(2);`,
      `let c = a + b;`,
    ].join("\n");

    const hOp = getHover(code, 10, 11); // `+` in `a + b`
    expect(hOp?.kind).toBe("method");
    expect(hOp?.signature).toBe("static func Num.+(Num, Num): Num");
    expect(hOp?.doc).toBe("Adds two Nums.");

    const staticComp = getCompletions(code.replace("let c = a + b;", "Num."), 10, 5);
    const labels = staticComp.items.map((i) => i.label);
    expect(labels).toContain("zero");
    expect(labels.some((l) => l.startsWith("op$"))).toBe(false);
  });

  it("records same-file and cross-module definition locations on hover entries", () => {
    const files: Record<string, string> = {
      "math_lib.qed": [
        `struct Vec2 {`,
        `  public const x: Double;`,
        `  func init(x: Double) { this.x = x; }`,
        `  func scale(k: Double): Double => this.x * k;`,
        `}`,
      ].join("\n"),
    };
    const loader = createModuleLoader((f) => files[f]);

    const mainCode = [
      `import "math_lib";`,
      `let v = Vec2(3.0);`,
      `let s = v.scale(2.0);`,
    ].join("\n");

    const res = analyze(mainCode, {
      file: "main.qed",
      moduleLoader: loader,
      collectIntelliSense: true,
    });
    expect(res.ok).toBe(true);

    // Local variable `v` on line 3 col 9 -> declared at line 2 col 5 in main.qed
    const vHover = findHover(res.hoverEntries, 3, 9);
    expect(vHover?.definition).toEqual({ file: "main.qed", line: 2, column: 5 });

    // Imported method `scale` on line 3 col 11 -> declared at line 4 col 8 in math_lib.qed
    const scaleHover = findHover(res.hoverEntries, 3, 11);
    expect(scaleHover?.definition).toEqual({ file: "math_lib.qed", line: 4, column: 8 });

    // Import path on line 1 col 10 -> opens math_lib.qed at 1:1
    const impHover = findHover(res.hoverEntries, 1, 10);
    expect(impHover?.definition).toEqual({ file: "math_lib.qed", line: 1, column: 1 });
  });
});
