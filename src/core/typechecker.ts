import { Expr, Stmt, TypeNode, AssignTarget, Visibility } from "./ast.js";
import { Token, TokenType } from "./token.js";
import { FuncOverload, Scope, SymbolEntry } from "./scope.js";
import { Type, Types, commonType, isAssignable, isThrowsCompatible, isInteger, isNumeric, isOrdered, isOrderedNumeric, mangleFuncName, optionalOf, paramsEqual, promoteInteger, promoteNumeric, typeEquals, typeToString, unwrapOptional, NumericPrimitiveName, isRepresentationSubtype } from "./types.js";
import { BUILTIN_MODULES, BUILTIN_MODULE_DOCS, BUILTIN_TYPE_DOCS, COLLECTION_CONSTRUCTOR_DOCS, lookupBuiltinMember, lookupBuiltinMemberInfo } from "./builtins.js";
import { Diagnostic, QEDError, TypeCheckError } from "./diagnostics.js";

export type ModuleLoader = (importPath: string) => {
  readonly stmts: readonly Stmt[];
  readonly diagnostics: readonly Diagnostic[]
} | undefined;

interface ModuleExports {
  readonly symbols: Map<string, SymbolEntry>;
  readonly classes: Map<string, ClassInfo>;
  readonly modules: Map<string, readonly Stmt[]>;
  readonly exprTypes: Map<Expr, Type>;
  readonly resolvedNames: Map<Stmt | Expr, string>;
  readonly coercions: Map<Expr, NumericPrimitiveName>;
}

export interface TypeCheckerOptions {
  readonly moduleLoader?: ModuleLoader;
  readonly moduleCache?: Map<string, ModuleExports>;
  readonly loadingModules?: Set<string>;
  readonly collectIntelliSense?: boolean;
  readonly completionProbe?: string;
}

export type SymbolKind =
  | "variable"
  | "const"
  | "parameter"
  | "function"
  | "method"
  | "field"
  | "property"
  | "class"
  | "type"
  | "module"
  | "keyword";

export interface HoverEntry {
  readonly line: number;
  readonly column: number;
  readonly length: number;
  readonly kind: SymbolKind;
  readonly signature: string;
  readonly doc?: string;
}

export type CompletionProbe =
  | { readonly kind: "member"; readonly objType: Type; readonly currentClass?: string }
  | { readonly kind: "super"; readonly parentClass: string; readonly currentClass: string }
  | { readonly kind: "type"; readonly allowVoid: boolean }
  | {
    readonly kind: "identifier";
    readonly symbols: ReadonlyMap<string, SymbolEntry>;
    readonly inClass: boolean;
    readonly hasSuper: boolean;
    readonly inMethod: boolean;
  };

interface LoopContext {
  readonly expectedValue?: Type;
  readonly breaks: Array<{ readonly expr: Expr; readonly type: Type }>;
  readonly finallyDepth: number;
  hasBareBreak: boolean;
}

interface FuncContext {
  readonly declaredReturn?: Type;
  readonly declaredThrows?: Type;
  readonly inferredReturns: Array<{ readonly expr?: Expr; readonly type: Type }>;
  readonly unhandledThrows: Array<{ readonly type: Type; readonly token: Token }>;
}

export interface FieldInfo {
  readonly type: Type;
  readonly isConst: boolean;
  readonly visibility: Visibility;
  readonly declaringClass: string;
  readonly runtimeName: string;
  readonly token: Token;
  readonly declOrder: number;
  readonly doc?: string;
}

export interface MethodInfo extends FuncOverload {
  readonly visibility: Visibility;
  readonly declaringClass: string;
  readonly token: Token;
}

interface ClassInfo {
  readonly name: string;
  parent?: string;
  readonly doc?: string;
  readonly fields: Map<string, FieldInfo>;
  readonly methods: Map<string, MethodInfo[]>;
}

interface InitTracker {
  readonly scope: Scope;
  currentIndex: number;
  readonly varIndex: Map<string, number>;
  readonly varNameByIndex: Map<number, string>;
  readonly captures: Map<string, Set<number>>;
  readonly deps: Map<string, Set<string>>;
  readonly refSites: Array<{ readonly name: string; readonly display: string; readonly index: number; readonly token: Token }>;
}

const SYNTH_TOKEN: Token = {
  type: TokenType.IDENT,
  lexeme: "Error",
  line: 1,
  column: 1,
};

function makeBuiltinErrorClasses(): ReadonlyMap<string, ClassInfo> {
  const errInits: MethodInfo[] = [
    {
      params: [Types.String],
      returnType: Types.Void,
      hasParens: true,
      mangledName: mangleFuncName("init", [Types.String]),
      token: SYNTH_TOKEN,
      doc: "Creates an error with a descriptive message.",
      visibility: "public",
      declaringClass: "Error"
    },
    {
      params: [],
      returnType: Types.Void,
      hasParens: true,
      mangledName: mangleFuncName("init", []),
      token: SYNTH_TOKEN,
      doc: "Creates an error with an empty message.",
      visibility: "public",
      declaringClass: "Error"
    },
  ];

  const errorCls: ClassInfo = {
    name: "Error",
    doc: "Base class for all throwable errors in QED.",
    fields: new Map([
      [
        "message",
        {
          type: Types.String,
          isConst: true,
          token: SYNTH_TOKEN,
          declOrder: 0,
          doc: "Human-readable description of the error.",
          visibility: "public",
          declaringClass: "Error",
          runtimeName: "message"
        },
      ],
    ]),
    methods: new Map([["init", errInits]]),
  };

  const makeSub = (name: string, doc: string): ClassInfo => ({
    name,
    parent: "Error",
    doc,
    fields: new Map(),
    methods: new Map(),
  });

  return new Map<string, ClassInfo>([
    ["Error", errorCls],
    ["MathError", makeSub("MathError", "Arithmetic or linear algebra failure (division by zero, singular matrix, negative factorial, etc.).")],
    ["BoundsError", makeSub("BoundsError", "Index out of bounds or missing Map key.")],
    ["ValueError", makeSub("ValueError", "Invalid value or empty Optional unwrap.")],
  ]);
}

const BUILTIN_ERROR_CLASSES = makeBuiltinErrorClasses();

export class TypeChecker {
  private scope = new Scope();

  private readonly moduleLoader?: ModuleLoader;
  private readonly moduleCache: Map<string, ModuleExports>;
  private readonly loadingModules: Set<string>;
  private readonly importedPaths = new Set<string>();

  private loopStack: LoopContext[] = [];
  private readonly funcStack: FuncContext[] = [];

  private readonly classes = new Map<string, ClassInfo>();
  private currentClass?: ClassInfo;

  private tryCatchStack: Array<readonly Type[]> = [];
  private inFinallyDepth = 0;

  public readonly exprTypes = new Map<Expr, Type>();
  public readonly loadedModules = new Map<string, readonly Stmt[]>();

  private currentMethodName?: string;
  public readonly resolvedNames = new Map<Stmt | Expr, string>();

  private diagnostics: Diagnostic[] = [];

  private readonly collectIntelliSense: boolean;
  private readonly completionProbe?: string;
  public readonly hoverEntries: HoverEntry[] = [];
  public probeResult?: CompletionProbe;

  public readonly coercions = new Map<Expr, NumericPrimitiveName>();
  private readonly initStack: InitTracker[] = [];
  private readonly enclosingHoisted: Array<{ readonly tracker: InitTracker; readonly key: string }> = [];
  private initializingFieldOrder?: number;

  private capture(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      if (err instanceof QEDError) {
        this.diagnostics.push(err.toDiagnostic());
      } else {
        throw err;
      }
    }
  }

  private commonClassAncestor = (a: string, b: string): string | undefined => {
    if (a === b) return a;
    const ancestorsA = new Set<string>();
    let curr: string | undefined = a;
    while (curr) {
      ancestorsA.add(curr);
      curr = this.classes.get(curr)?.parent;
    }
    curr = b;
    while (curr) {
      if (ancestorsA.has(curr)) return curr;
      curr = this.classes.get(curr)?.parent;
    }
    return undefined;
  };

  private isErrorType(t: Type): boolean {
    return t.kind === "Class" && (t.name === "Error" || this.isSubclass(t.name, "Error"));
  }

  private isErrorCovered(errType: Type, catchType: Type): boolean {
    if (typeEquals(errType, catchType)) return true;
    return (
      errType.kind === "Class" &&
      catchType.kind === "Class" &&
      this.isSubclass(errType.name, catchType.name)
    );
  }

  private privateRuntimeKey(className: string, key: string): string {
    return `${className}#${key}`;
  }

  private visibilityRank(v: Visibility): number {
    return v === "private" ? 0 : v === "protected" ? 1 : 2;
  }

  private visPrefix(v: Visibility): string {
    return v === "public" ? "" : `${v} `;
  }

  public isMemberAccessible(
    visibility: Visibility,
    declaringClass: string,
    receiverClass: string,
    fromClass?: string,
    isSuper = false
  ): boolean {
    if (visibility === "public") return true;
    if (!fromClass) return false;

    if (visibility === "private") {
      return !isSuper && fromClass === declaringClass;
    }

    // protected: caller must be declaringClass or a subclass,
    // and (unless calling via `super`) receiver must be an instance of caller or its subclass
    const inHierarchy = fromClass === declaringClass || this.isSubclass(fromClass, declaringClass);
    if (!inHierarchy) return false;
    if (isSuper) return true;
    return receiverClass === fromClass || this.isSubclass(receiverClass, fromClass);
  }

  private assertMemberAccessible(
    visibility: Visibility,
    declaringClass: string,
    receiverClass: string,
    kind: "field" | "method" | "constructor",
    name: string,
    token: Token,
    isSuper = false
  ): void {
    const from = this.currentClass?.name;
    if (this.isMemberAccessible(visibility, declaringClass, receiverClass, from, isSuper)) {
      return;
    }
    if (visibility === "private") {
      throw new TypeCheckError(
        `Cannot access private ${kind} '${name}' of class '${declaringClass}'.`,
        token
      );
    }
    if (from && (from === declaringClass || this.isSubclass(from, declaringClass))) {
      throw new TypeCheckError(
        `Protected ${kind} '${name}' of class '${declaringClass}' is only accessible through an instance of '${from}' or its subclasses.`,
        token
      );
    }
    throw new TypeCheckError(
      `Cannot access protected ${kind} '${name}' of class '${declaringClass}' from outside its class hierarchy.`,
      token
    );
  }

  constructor(options: TypeCheckerOptions = {}) {
    this.moduleLoader = options.moduleLoader;
    this.moduleCache = options.moduleCache ?? new Map();
    this.loadingModules = options.loadingModules ?? new Set();
    this.collectIntelliSense = options.collectIntelliSense ?? false;
    this.completionProbe = options.completionProbe;
    for (const [name, info] of BUILTIN_ERROR_CLASSES) {
      this.classes.set(name, info);
    }
  }

  public checkProgram(stmts: readonly Stmt[]): Diagnostic[] {
    this.loadedModules.clear();
    this.coercions.clear();
    this.diagnostics = [];
    this.hoverEntries.length = 0;
    this.probeResult = undefined;
    for (const stmt of stmts) {
      if (stmt.kind === "ImportDecl") this.capture(() => this.processImport(stmt));
    }
    for (const stmt of stmts) {
      if (stmt.kind !== "ClassDecl") continue;
      this.capture(() => {
        const name = stmt.identifier.lexeme;
        if (this.classes.has(name)) {
          throw new TypeCheckError(`Class '${name}' is already declared.`, stmt.identifier);
        }
        this.classes.set(name, { name, doc: stmt.docComment, fields: new Map(), methods: new Map() });
      });
    }
    for (const stmt of stmts) {
      if (stmt.kind === "ClassDecl" && stmt.inherits) {
        this.capture(() => this.linkSuperclass(stmt));
      }
    }
    for (const stmt of stmts) {
      if (stmt.kind === "FuncDecl") this.capture(() => this.hoistFuncSignature(stmt));
      else if (stmt.kind === "ClassDecl") this.capture(() => this.hoistClassMembers(stmt));
    }
    const topTracker = this.createInitTracker(this.scope);
    this.initStack.push(topTracker);
    try {
      for (let i = 0; i < stmts.length; i++) {
        topTracker.currentIndex = i;
        this.capture(() => this.checkStmt(stmts[i]));
      }
      this.validateInitOrder(topTracker);
    } finally {
      this.initStack.pop();
    }

    for (const stmt of stmts) {
      if (stmt.kind === "ClassDecl" && stmt.inherits) {
        this.capture(() => this.validateClassOverrides(stmt.identifier.lexeme));
      }
    }

    return this.diagnostics;
  }

  private linkSuperclass(stmt: Stmt): void {
    if (stmt.kind === "ClassDecl" && stmt.inherits) {
      const cls = this.classes.get(stmt.identifier.lexeme)!;
      const parentName = stmt.inherits.lexeme;

      if (!this.classes.has(parentName)) {
        throw new TypeCheckError(`Superclass '${parentName}' is not defined.`, stmt.inherits);
      }
      cls.parent = parentName;
      const parentCls = this.classes.get(parentName);
      this.recordHover(
        stmt.inherits,
        "class",
        `class ${parentCls?.name}${parentCls?.parent ? ` inherits ${parentCls.parent}` : ""}`,
        parentCls?.doc
      );

      // Cycle detection
      let cursor: string | undefined = parentName;
      while (cursor) {
        if (cursor === cls.name) {
          throw new TypeCheckError(`Circular inheritance detected involving '${cls.name}'.`, stmt.inherits);
        }
        cursor = this.classes.get(cursor)?.parent;
      }
    }
  }

  private validateClassOverrides(className: string): void {
    const cls = this.classes.get(className);
    if (!cls || !cls.parent) return;
    const parentName = cls.parent;

    for (const [fieldName, field] of cls.fields) {
      if (this.lookupInheritedField(parentName, fieldName)) {
        this.diagnostics.push(
          new TypeCheckError(
            `Class '${cls.name}' cannot redeclare inherited field '${fieldName}'.`,
            field.token
          ).toDiagnostic()
        );
      } else if (this.lookupInheritedMethods(parentName, fieldName).length > 0) {
        this.diagnostics.push(
          new TypeCheckError(
            `Field '${fieldName}' in class '${cls.name}' conflicts with inherited method '${fieldName}'.`,
            field.token
          ).toDiagnostic()
        );
      }
    }

    for (const [methodName, overloads] of cls.methods) {
      if (methodName === "init") continue;

      const parentField = this.lookupInheritedField(parentName, methodName);
      if (parentField) {
        for (const m of overloads) {
          this.diagnostics.push(
            new TypeCheckError(
              `Method '${methodName}' in class '${cls.name}' conflicts with inherited field '${methodName}'.`,
              m.token
            ).toDiagnostic()
          );
        }
        continue;
      }

      const parentOverloads = this.lookupInheritedMethods(parentName, methodName);
      if (parentOverloads.length === 0) continue;

      for (const m of overloads) {
        const parenConflict = parentOverloads.find((pm) => pm.hasParens !== m.hasParens);
        if (parenConflict) {
          this.diagnostics.push(
            new TypeCheckError(
              `Method '${methodName}' in class '${cls.name}' must match parameterless/parenthesized form of superclass method.`,
              m.token
            ).toDiagnostic()
          );
          continue;
        }

        const overridden = parentOverloads.find((pm) => paramsEqual(m.params, pm.params));
        if (overridden) {
          if (m.returnType && overridden.returnType) {
            if (!isRepresentationSubtype(m.returnType, overridden.returnType, this.isSubclass)) {
              this.diagnostics.push(
                new TypeCheckError(
                  `Override '${cls.name}.${methodName}' returns '${typeToString(m.returnType)}', which is not assignable to superclass return type '${typeToString(overridden.returnType)}'.`,
                  m.token
                ).toDiagnostic()
              );
            }
            if (!isThrowsCompatible(m.throwsType, overridden.throwsType, this.isSubclass)) {
              const expected = overridden.throwsType
                ? `'throws ${typeToString(overridden.throwsType)}'`
                : "non-throwing";
              this.diagnostics.push(
                new TypeCheckError(
                  `Override '${cls.name}.${methodName}' declares 'throws ${typeToString(m.throwsType!)}', which is incompatible with ${expected} superclass method.`,
                  m.token
                ).toDiagnostic()
              );
            }
            if (this.visibilityRank(m.visibility) < this.visibilityRank(overridden.visibility)) {
              this.diagnostics.push(
                new TypeCheckError(
                  `Override '${cls.name}.${methodName}' cannot narrow visibility from '${overridden.visibility}' to '${m.visibility}'.`,
                  m.token
                ).toDiagnostic()
              );
            }
          }
        }
      }
    }
  }

  private processImport(stmt: Extract<Stmt, { kind: "ImportDecl" }>): void {
    const importPath = stmt.path.lexeme.slice(1, -1);

    if (this.importedPaths.has(importPath)) return;
    this.importedPaths.add(importPath);

    const builtin = BUILTIN_MODULES.get(importPath);
    if (builtin) {
      for (const [name, entry] of builtin) {
        const existing = this.scope.lookup(name);
        if (existing && existing !== entry) {
          throw new TypeCheckError(
            `Import '${importPath}' conflicts with existing symbol '${name}'.`,
            stmt.path
          );
        }
        if (!existing) {
          this.scope.define(name, entry);
        }
      }
      this.recordHover(stmt.path, "module", `import "${importPath}"`, BUILTIN_MODULE_DOCS.get(importPath));
      return;
    }

    if (!this.moduleLoader) {
      throw new TypeCheckError(`Unknown module '${importPath}'.`, stmt.path);
    }

    if (this.loadingModules.has(importPath)) {
      throw new TypeCheckError(`Circular import detected involving '${importPath}'.`, stmt.path);
    }

    let exports = this.moduleCache.get(importPath);
    if (!exports) {
      const loaded = this.moduleLoader(importPath);
      if (!loaded) {
        throw new TypeCheckError(`Cannot resolve module '${importPath}'.`, stmt.path);
      }

      const loadDiags = loaded.diagnostics ?? [];
      for (const d of loadDiags) {
        this.diagnostics.push(d.file ? d : { ...d, file: importPath });
      }

      this.loadingModules.add(importPath);
      try {
        const child = new TypeChecker({
          moduleLoader: this.moduleLoader,
          moduleCache: this.moduleCache,
          loadingModules: this.loadingModules,
        });
        const childDiags = child.checkProgram(loaded.stmts);
        for (const d of childDiags) {
          this.diagnostics.push(d.file ? d : { ...d, file: importPath });
        }

        const modMap = new Map(child.loadedModules);
        modMap.set(importPath, loaded.stmts);
        exports = {
          symbols: new Map(child.scope.entries()),
          classes: new Map(child.classes),
          modules: modMap,
          exprTypes: new Map(child.exprTypes),
          resolvedNames: new Map(child.resolvedNames),
          coercions: new Map(child.coercions)
        };
        if (loadDiags.length === 0 && childDiags.length === 0) {
          this.moduleCache.set(importPath, exports);
        }
      } finally {
        this.loadingModules.delete(importPath);
      }
    }

    for (const [depPath, depStmts] of exports.modules) {
      if (!this.loadedModules.has(depPath)) {
        this.loadedModules.set(depPath, depStmts);
      }
    }
    for (const [expr, type] of exports.exprTypes) {
      this.exprTypes.set(expr, type);
    }
    for (const [node, mangled] of exports.resolvedNames) {
      this.resolvedNames.set(node, mangled);
    }
    for (const [expr, tag] of exports.coercions) {
      this.coercions.set(expr, tag);
    }

    for (const [name, clsInfo] of exports.classes) {
      const existing = this.classes.get(name);
      if (existing && existing !== clsInfo) {
        throw new TypeCheckError(
          `Import '${importPath}' conflicts with existing class '${name}'.`,
          stmt.path
        );
      }
      this.classes.set(name, clsInfo);
    }

    for (const [name, entry] of exports.symbols) {
      const existing = this.scope.lookupOwn(name);
      if (!existing) {
        this.scope.define(
          name,
          entry.overloads ? { ...entry, overloads: [...entry.overloads] } : entry
        );
        continue;
      }
      if (existing === entry) continue;

      if (existing.overloads && entry.overloads) {
        for (const ov of entry.overloads) {
          if (existing.overloads.includes(ov)) continue;
          if (existing.overloads.some((e) => !e.hasParens || !ov.hasParens)) {
            throw new TypeCheckError(
              `Import '${importPath}' conflicts with parameterless function '${name}'.`,
              stmt.path
            );
          }
          if (existing.overloads.some((e) => paramsEqual(e.params, ov.params))) {
            throw new TypeCheckError(
              `Import '${importPath}' has duplicate overload for function '${name}'.`,
              stmt.path
            );
          }
          existing.overloads.push(ov);
        }
        continue;
      }

      throw new TypeCheckError(
        `Import '${importPath}' conflicts with existing symbol '${name}'.`,
        stmt.path
      );
    }
  }

  private resolveFuncParams(stmt: Extract<Stmt, { kind: "FuncDecl" }>): Type[] {
    return stmt.params.map((p) => {
      if (!p.typeAnnotation) {
        throw new TypeCheckError(
          `Parameter '${p.name.lexeme}' of function '${stmt.identifier.lexeme}' requires a type annotation.`,
          p.name
        );
      }
      return this.resolveTypeNode(p.typeAnnotation);
    });
  }

  private resolveErrorType(node: TypeNode): Type {
    const t = this.resolveTypeNode(node);
    if (!this.isErrorType(t)) {
      throw new TypeCheckError(
        `Error type must be 'Error' or a subclass of 'Error', got '${typeToString(t)}'.`,
        node.kind === "NamedType" ? node.name : SYNTH_TOKEN
      );
    }
    return t;
  }

  private hoistFuncSignature(stmt: Extract<Stmt, { kind: "FuncDecl" }>): void {
    const name = stmt.identifier.lexeme;
    const params = this.resolveFuncParams(stmt);
    const hasParens = stmt.hasParens ?? true;
    const returnType = stmt.returnType ? this.resolveTypeNode(stmt.returnType, true) : undefined;
    const throwsType = stmt.throwsType ? this.resolveErrorType(stmt.throwsType) : undefined;
    const mangledName = mangleFuncName(name, params);

    this.resolvedNames.set(stmt, mangledName);

    const overload: FuncOverload = { params, returnType, throwsType, hasParens, mangledName, doc: stmt.docComment };
    const existing = this.scope.lookupOwn(name);

    if (!existing) {
      const fnType: Type = {
        kind: "Function",
        params,
        returnType: returnType ?? Types.Void,
        throwsType,
        hasParens,
      };
      this.scope.define(name, { type: fnType, isConst: true, overloads: [overload], doc: stmt.docComment });
      return;
    }

    if (!existing.overloads) {
      throw new TypeCheckError(`'${name}' is already declared in this scope.`, stmt.identifier);
    }
    if (!hasParens || existing.overloads.some((o) => !o.hasParens)) {
      throw new TypeCheckError(
        `Cannot overload parameterless function '${name}'.`,
        stmt.identifier
      );
    }
    if (existing.overloads.some((o) => paramsEqual(o.params, params))) {
      throw new TypeCheckError(
        `Duplicate overload for function '${name}(${params.map(typeToString).join(", ")})'.`,
        stmt.identifier
      );
    }
    existing.overloads.push(overload);
  }

  private hoistClassMembers(stmt: Extract<Stmt, { kind: "ClassDecl" }>): void {
    const cls = this.classes.get(stmt.identifier.lexeme)!;

    for (let idx = 0; idx < stmt.members.length; idx++) {
      const member = stmt.members[idx];
      if (member.kind === "VarDecl" && member.typeAnnotation) {
        const fieldName = member.name.lexeme;
        if (cls.fields.has(fieldName) || cls.methods.has(fieldName)) {
          throw new TypeCheckError(`Duplicate member '${fieldName}' in class '${cls.name}'.`, member.name);
        }
        const visibility: Visibility = member.visibility ?? "public";
        const runtimeName =
          visibility === "private" ? this.privateRuntimeKey(cls.name, fieldName) : fieldName;
        this.resolvedNames.set(member, runtimeName);
        cls.fields.set(fieldName, {
          type: this.resolveTypeNode(member.typeAnnotation),
          isConst: member.isConst,
          visibility,
          declaringClass: cls.name,
          runtimeName,
          token: member.name,
          doc: member.docComment,
          declOrder: idx,
        });
      } else if (member.kind === "FuncDecl") {
        const methodName = member.identifier.lexeme;
        if (cls.fields.has(methodName)) {
          throw new TypeCheckError(`Duplicate member '${methodName}' in class '${cls.name}'.`, member.identifier);
        }
        const params = this.resolveFuncParams(member);
        const hasParens = member.hasParens ?? true;
        if (methodName === "init" && !hasParens) {
          throw new TypeCheckError("'init' constructor must declare parameter parentheses '()'.", member.identifier);
        }
        const returnType = member.returnType
          ? this.resolveTypeNode(member.returnType, true)
          : methodName === "init"
            ? Types.Void
            : undefined;
        const throwsType = member.throwsType ? this.resolveErrorType(member.throwsType) : undefined;
        const visibility: Visibility = member.visibility ?? "public";
        const baseMangled = mangleFuncName(methodName, params);
        const mangledName =
          visibility === "private" ? this.privateRuntimeKey(cls.name, baseMangled) : baseMangled;
        this.resolvedNames.set(member, mangledName);

        const list = cls.methods.get(methodName) ?? [];
        if (list.length > 0) {
          if (!hasParens || list.some((m) => !m.hasParens)) {
            throw new TypeCheckError(
              `Cannot overload parameterless method '${methodName}' in class '${cls.name}'.`,
              member.identifier
            );
          }
          if (list.some((m) => paramsEqual(m.params, params))) {
            throw new TypeCheckError(
              `Duplicate overload for method '${cls.name}.${methodName}(${params.map(typeToString).join(", ")})'.`,
              member.identifier
            );
          }
        }
        list.push({
          params,
          returnType,
          throwsType,
          hasParens,
          mangledName,
          visibility,
          declaringClass: cls.name,
          token: member.identifier,
          doc: member.docComment,
        });
        cls.methods.set(methodName, list);
      }
    }
  }

  private checkStmt(stmt: Stmt): void {
    switch (stmt.kind) {
      case "VarDecl": {
        const expected = stmt.typeAnnotation
          ? this.resolveTypeNode(stmt.typeAnnotation)
          : undefined;

        const initType = this.checkExpr(stmt.initializer, expected);

        if (expected && !isAssignable(initType, expected, this.isSubclass)) {
          throw new TypeCheckError(
            `Cannot assign '${typeToString(initType)}' to '${stmt.name.lexeme}' of type '${typeToString(expected)}'.`,
            stmt.name
          );
        }
        if (expected) this.recordCoercion(stmt.initializer, initType, expected);

        if (!expected && initType.kind === "Primitive" && initType.name === "None") {
          throw new TypeCheckError(
            `Cannot infer type of '${stmt.name.lexeme}' from 'None'; add an explicit type annotation.`,
            stmt.name
          );
        }

        const varType = expected ?? initType;
        if (!this.scope.define(stmt.name.lexeme, { type: varType, isConst: stmt.isConst, doc: stmt.docComment })) {
          throw new TypeCheckError(`Variable '${stmt.name.lexeme}' is already declared in this scope.`, stmt.name);
        }
        const activeTracker = this.findTracker(this.scope);
        if (activeTracker) {
          activeTracker.varIndex.set(stmt.name.lexeme, activeTracker.currentIndex);
          activeTracker.varNameByIndex.set(activeTracker.currentIndex, stmt.name.lexeme);
        }
        this.recordHover(
          stmt.name,
          stmt.isConst ? "const" : "variable",
          `${stmt.isConst ? "const" : "let"} ${stmt.name.lexeme}: ${typeToString(varType)}`,
          stmt.docComment
        );
        return;
      }

      case "ExprStmt":
        this.checkExpr(stmt.expr);
        return;

      case "ContinueStmt": {
        if (this.loopStack.length === 0) {
          throw new TypeCheckError("'continue' can only be used inside a loop.", stmt.token);
        }
        const loop = this.loopStack[this.loopStack.length - 1];
        if (loop.finallyDepth < this.inFinallyDepth) {
          throw new TypeCheckError(`'continue' cannot exit a 'finally' block.`, stmt.token);
        }
        return;
      }

      case "BreakStmt": {
        const loop = this.loopStack[this.loopStack.length - 1];
        if (!loop) {
          throw new TypeCheckError("'break' can only be used inside a loop.", stmt.token);
        }
        if (loop.finallyDepth < this.inFinallyDepth) {
          throw new TypeCheckError(`'break' cannot exit a 'finally' block.`, stmt.token);
        }

        if (!stmt.returned) {
          loop.hasBareBreak = true;
          return;
        }

        const valType = this.checkExpr(stmt.returned, loop.expectedValue);
        if (loop.expectedValue && !isAssignable(valType, loop.expectedValue, this.isSubclass)) {
          throw new TypeCheckError(
            `Cannot break with '${typeToString(valType)}'; expected '${typeToString(loop.expectedValue)}'.`,
            stmt.token
          );
        }
        loop.breaks.push({ expr: stmt.returned, type: valType });
        return;
      }

      case "ReturnStmt": {
        const fn = this.funcStack[this.funcStack.length - 1];
        if (!fn) {
          throw new TypeCheckError("'return' can only be used inside a function.", stmt.token);
        }
        if (this.inFinallyDepth > 0) {
          throw new TypeCheckError("'return' is not allowed inside a 'finally' block.", stmt.token);
        }

        const retType = stmt.returned
          ? this.checkExpr(stmt.returned, fn.declaredReturn)
          : Types.Void;

        if (fn.declaredReturn) {
          if (!isAssignable(retType, fn.declaredReturn, this.isSubclass)) {
            throw new TypeCheckError(
              `Cannot return '${typeToString(retType)}' from function returning '${typeToString(fn.declaredReturn)}'.`,
              stmt.token
            );
          }
          if (stmt.returned) {
            this.recordCoercion(stmt.returned, retType, fn.declaredReturn);
          }
        } else {
          fn.inferredReturns.push({ expr: stmt.returned, type: retType });
        }
        return;
      }

      case "ThrowStmt": {
        const errType = this.checkExpr(stmt.value);
        if (!this.isErrorType(errType)) {
          throw new TypeCheckError(
            `Cannot throw '${typeToString(errType)}'; thrown value must be 'Error' or a subclass of 'Error'.`,
            stmt.token
          );
        }
        this.recordThrownError(errType, stmt.token);
        return;
      }

      case "FuncDecl": {
        this.checkFuncBody(stmt, false);
        return;
      }

      case "ClassDecl": {
        if (this.scope.parent !== undefined) {
          throw new TypeCheckError("'class' declarations are only allowed at the top level.", stmt.identifier);
        }
        const cls = this.classes.get(stmt.identifier.lexeme)!;
        const prevClass = this.currentClass;
        this.currentClass = cls;
        this.recordHover(stmt.identifier, "class", `class ${cls.name} ${cls.parent ? `inherits ${cls.parent}` : ""}`, cls.doc);

        const topTracker = this.findTracker(this.scope);
        if (topTracker) {
          if (cls.parent) {
            let set = topTracker.deps.get(`class:${cls.name}`);
            if (!set) {
              set = new Set();
              topTracker.deps.set(`class:${cls.name}`, set);
            }
            set.add(`class:${cls.parent}`);
          }
          this.enclosingHoisted.push({ tracker: topTracker, key: `class:${cls.name}` });
        }
        try {
          for (let idx = 0; idx < stmt.members.length; idx++) {
            const member = stmt.members[idx];
            if (member.kind !== "VarDecl") continue;
            this.capture(() => {
              const prevFieldOrder = this.initializingFieldOrder;
              this.initializingFieldOrder = idx;
              try {
                if (member.typeAnnotation) {
                  const field = cls.fields.get(member.name.lexeme);
                  if (!field) return;
                  const initType = this.checkExpr(member.initializer, field.type);
                  if (!isAssignable(initType, field.type, this.isSubclass)) {
                    throw new TypeCheckError(
                      `Cannot assign '${typeToString(initType)}' to field '${member.name.lexeme}' of type '${typeToString(field.type)}'.`,
                      member.name
                    );
                  }
                  this.recordCoercion(member.initializer, initType, field.type);
                  this.recordHover(
                    member.name,
                    "field",
                    `${this.visPrefix(member.visibility ?? "public")}${member.isConst ? "const" : "let"} ${cls.name}.${member.name.lexeme}: ${typeToString(field.type)}`,
                    field.doc
                  );
                } else {
                  const fieldName = member.name.lexeme;
                  if (cls.fields.has(fieldName) || cls.methods.has(fieldName)) {
                    throw new TypeCheckError(`Duplicate member '${fieldName}' in class '${cls.name}'.`, member.name);
                  }
                  const initType = this.checkExpr(member.initializer);
                  if (initType.kind === "Primitive" && initType.name === "None") {
                    throw new TypeCheckError(
                      `Cannot infer type of field '${fieldName}' from 'None'; add an explicit type annotation.`,
                      member.name
                    );
                  }
                  const visibility: Visibility = member.visibility ?? "public";
                  const runtimeName =
                    visibility === "private" ? this.privateRuntimeKey(cls.name, fieldName) : fieldName;
                  this.resolvedNames.set(member, runtimeName);
                  cls.fields.set(fieldName, {
                    type: initType,
                    isConst: member.isConst,
                    visibility,
                    declaringClass: cls.name,
                    runtimeName,
                    token: member.name,
                    declOrder: idx,
                    doc: member.docComment,
                  });
                  this.recordHover(
                    member.name,
                    "field",
                    `${member.isConst ? "const" : "let"} ${cls.name}.${fieldName}: ${typeToString(initType)}`,
                    member.docComment
                  );
                }
              } finally {
                this.initializingFieldOrder = prevFieldOrder;
              }
            });
          }

          for (const member of stmt.members) {
            if (member.kind === "FuncDecl") {
              this.capture(() => this.checkFuncBody(member, true));
            }
          }
        } finally {
          if (topTracker) this.enclosingHoisted.pop();
          this.currentClass = prevClass;
        }
        return;
      }

      case "ImportDecl": {
        if (this.scope.parent !== undefined) {
          throw new TypeCheckError("'import' statements are only allowed at the top level.", stmt.path);
        }
        return;
      }

      default: {
        const _exhaustive: never = stmt;
        throw new TypeCheckError(`Unhandled statement kind: ${(_exhaustive as Stmt).kind}`);
      }
    }
  }

  private checkFuncBody(stmt: Extract<Stmt, { kind: "FuncDecl" }>, isMethod: boolean): void {
    const name = stmt.identifier.lexeme;
    const paramTypes = this.resolveFuncParams(stmt);
    const declaredReturn = stmt.returnType
      ? this.resolveTypeNode(stmt.returnType, true)
      : isMethod && name === "init"
        ? Types.Void
        : undefined;
    const declaredThrows = stmt.throwsType ? this.resolveErrorType(stmt.throwsType) : undefined;
    const visibility: Visibility = isMethod ? (stmt.visibility ?? "public") : "public";
    const baseMangled = mangleFuncName(name, paramTypes);
    const mangledName =
      isMethod && this.currentClass && visibility === "private"
        ? this.privateRuntimeKey(this.currentClass.name, baseMangled)
        : baseMangled;
    this.resolvedNames.set(stmt, mangledName);

    const recordDeclHover = (retType: Type): void => {
      const paramsStr = (stmt.hasParens ?? true)
        ? `(${paramTypes.map(typeToString).join(", ")})`
        : "";
      const owner = isMethod && this.currentClass ? `${this.currentClass.name}.` : "";
      const throwStr = declaredThrows ? ` throws ${typeToString(declaredThrows)}` : "";
      this.recordHover(
        stmt.identifier,
        isMethod ? "method" : "function",
        `${this.visPrefix(visibility)}func ${owner}${name}${paramsStr}: ${typeToString(retType)}${throwStr}`,
        stmt.docComment
      );
    };

    if (declaredReturn) {
      recordDeclHover(declaredReturn);
    }

    const prevScope = this.scope;
    const prevMethodName = this.currentMethodName;
    this.scope = new Scope(prevScope);
    this.currentMethodName = isMethod
      ? name
      : prevMethodName
        ? "<closure>"
        : undefined;

    const fnCtx: FuncContext = { declaredReturn, declaredThrows, inferredReturns: [], unhandledThrows: [] };
    this.funcStack.push(fnCtx);

    const ownerTracker = !isMethod ? this.findTracker(prevScope) : undefined;
    if (ownerTracker) {
      this.enclosingHoisted.push({ tracker: ownerTracker, key: `fn:${mangledName}` });
    }

    let bodyType: Type;
    const prevLoops = this.loopStack;
    const prevTryStack = this.tryCatchStack;
    const prevFinallyDepth = this.inFinallyDepth;
    this.loopStack = [];
    this.tryCatchStack = [];
    this.inFinallyDepth = 0;
    try {
      stmt.params.forEach((param, i) => {
        if (!this.scope.define(param.name.lexeme, { type: paramTypes[i], isConst: true })) {
          throw new TypeCheckError(`Duplicate parameter '${param.name.lexeme}'.`, param.name);
        }
        this.recordHover(param.name, "parameter", `${param.name.lexeme}: ${typeToString(paramTypes[i])}`);
      });

      bodyType = this.checkExpr(stmt.body, declaredReturn);
    } finally {
      this.funcStack.pop();
      if (ownerTracker) this.enclosingHoisted.pop();
      this.scope = prevScope;
      this.loopStack = prevLoops;
      this.currentMethodName = prevMethodName;
      this.tryCatchStack = prevTryStack;
      this.inFinallyDepth = prevFinallyDepth;
    }

    if (fnCtx.unhandledThrows.length > 0) {
      let combinedName: string | undefined =
        declaredThrows?.kind === "Class" ? declaredThrows.name : undefined;
      for (const u of fnCtx.unhandledThrows) {
        if (u.type.kind === "Class") {
          combinedName = combinedName
            ? this.commonClassAncestor(combinedName, u.type.name)
            : u.type.name;
        }
      }
      const suggestion = combinedName ?? "Error";
      for (const u of fnCtx.unhandledThrows) {
        const cur = declaredThrows
          ? `function '${name}' only declares 'throws ${typeToString(declaredThrows)}'`
          : `function '${name}' does not declare 'throws'`;
        this.diagnostics.push(
          new TypeCheckError(
            `Unhandled error '${typeToString(u.type)}': ${cur}. Catch it or declare 'throws ${suggestion}'.`,
            u.token
          ).toDiagnostic()
        );
      }
    }

    if (declaredReturn) {
      if (!isAssignable(bodyType, declaredReturn, this.isSubclass)) {
        throw new TypeCheckError(
          `Function '${name}' declared return type '${typeToString(declaredReturn)}', but body evaluates to '${typeToString(bodyType)}'.`,
          stmt.identifier
        );
      }
      this.recordCoercion(stmt.body, bodyType, declaredReturn);
      return;
    }

    const allReturns = [...fnCtx.inferredReturns];
    if (!(bodyType.kind === "Primitive" && bodyType.name === "Never")) {
      allReturns.push({ expr: stmt.body, type: bodyType });
    }

    let inferred: Type = Types.Void;
    if (allReturns.length > 0) {
      inferred = allReturns[0].type;
      for (let i = 1; i < allReturns.length; i++) {
        const merged = commonType(inferred, allReturns[i].type, this.isSubclass, this.commonClassAncestor);
        if (!merged) {
          throw new TypeCheckError(
            `Incompatible return types in function '${name}': '${typeToString(inferred)}' and '${typeToString(allReturns[i].type)}'.`,
            stmt.identifier
          );
        }
        inferred = merged;
      }
    }

    for (const ret of allReturns) {
      if (ret.expr) this.recordCoercion(ret.expr, ret.type, inferred);
    }

    if (isMethod && this.currentClass) {
      const list = this.currentClass.methods.get(name);
      const target = list?.find((m) => m.mangledName === mangledName);
      if (target) target.returnType = inferred;
    } else {
      const entry = prevScope.lookupOwn(name);
      const target = entry?.overloads?.find((o) => o.mangledName === mangledName);
      if (target) target.returnType = inferred;
    }

    recordDeclHover(inferred);
  }

  public checkExpr(expr: Expr, expected?: Type): Type {
    const resolved = this.inferExpr(expr, expected);
    this.exprTypes.set(expr, resolved);
    return resolved;
  }

  private checkAssignTarget(target: AssignTarget, opToken: Token): Type {
    if (target.kind === "Identifier") {
      const found = this.scope.lookupWithOwner(target.name);
      if (!found) {
        throw new TypeCheckError(`Undefined variable '${target.name}'.`, target.token);
      }
      const { entry, owner } = found;
      if (entry.isConst) {
        throw new TypeCheckError(`Cannot reassign constant '${target.name}'.`, opToken);
      }
      this.recordVarRead(target.name, owner);
      this.recordHover(target.token, "variable", `let ${target.name}: ${typeToString(entry.type)}`, entry.doc);
      return entry.type;
    }

    if (target.kind === "Index") {
      const objType = this.checkExpr(target.object);
      if (objType.kind === "Primitive" && objType.name === "String") {
        throw new TypeCheckError("Cannot mutate a String by index.", opToken);
      }
      this.checkMutableTarget(target.object, "mutate", opToken);
      return this.checkExpr(target);
    }

    // MemberAccess
    const prop = target.name.lexeme;
    let objName: string;
    let field: FieldInfo | undefined;

    if (this.initializingFieldOrder !== undefined && target.object.kind === "ThisExpr") {
      objName = this.currentClass!.name;
      this.exprTypes.set(target.object, { kind: "Class", name: objName });
      field = this.checkThisFieldInInit(target.name);
    } else {
      const objType = this.checkExpr(target.object);
      if (objType.kind !== "Class") {
        throw new TypeCheckError(`Cannot assign to property of non-class type '${typeToString(objType)}'.`, opToken);
      }
      objName = objType.name;
      field = this.lookupField(objName, prop);
    }

    if (!field) {
      const priv = this.lookupField(objName, prop, true);
      if (priv) {
        throw new TypeCheckError(
          `Cannot access private field '${prop}' of class '${priv.declaringClass}'.`,
          target.name
        );
      }
      throw new TypeCheckError(`Class '${objName}' has no mutable field '${prop}'.`, target.name);
    }
    this.assertMemberAccessible(field.visibility, field.declaringClass, objName, "field", prop, target.name);
    if (field.isConst) {
      throw new TypeCheckError(`Cannot reassign constant field '${prop}'.`, opToken);
    }
    this.exprTypes.set(target, field.type);
    this.resolvedNames.set(target, field.runtimeName);
    this.recordHover(
      target.name,
      "field",
      `${this.visPrefix(field.visibility)}let ${objName}.${prop}: ${typeToString(field.type)}`,
      field.doc
    );
    return field.type;
  }

  private checkBinary(op: Token, left: Type, right: Type): Type {
    const fail = (): never => {
      throw new TypeCheckError(
        `Operator '${op.lexeme}' cannot be applied to '${typeToString(left)}' and '${typeToString(right)}'.`,
        op
      );
    };

    switch (op.type) {
      // Additive: numbers, vectors, matrices, string concat
      case TokenType.PLUS:
      case TokenType.MINUS: {
        const num = promoteNumeric(left, right);
        if (num) return num;

        if (left.kind === "Vector" && right.kind === "Vector") {
          return { kind: "Vector", element: promoteNumeric(left.element, right.element)! };
        }
        if (left.kind === "Matrix" && right.kind === "Matrix") {
          return { kind: "Matrix", element: promoteNumeric(left.element, right.element)! };
        }

        const isStr = (t: Type) => t.kind === "Primitive" && t.name === "String";
        const isVoidLike = (t: Type) =>
          t.kind === "Primitive" && (t.name === "Void" || t.name === "Never");

        if (
          op.type === TokenType.PLUS &&
          ((isStr(left) && !isVoidLike(right)) || (isStr(right) && !isVoidLike(left)))
        ) {
          return Types.String;
        }

        return fail();
      }

      // Multiplicative: numbers, scalar*vec/mat, mat*vec, mat*mat, dot product
      case TokenType.STAR: {
        const num = promoteNumeric(left, right);
        if (num) return num;

        if (isNumeric(left) && right.kind === "Vector") {
          return { kind: "Vector", element: promoteNumeric(left, right.element)! };
        }
        if (left.kind === "Vector" && isNumeric(right)) {
          return { kind: "Vector", element: promoteNumeric(left.element, right)! };
        }
        if (isNumeric(left) && right.kind === "Matrix") {
          return { kind: "Matrix", element: promoteNumeric(left, right.element)! };
        }
        if (left.kind === "Matrix" && isNumeric(right)) {
          return { kind: "Matrix", element: promoteNumeric(left.element, right)! };
        }
        if (left.kind === "Matrix" && right.kind === "Vector") {
          return { kind: "Vector", element: promoteNumeric(left.element, right.element)! };
        }
        if (left.kind === "Vector" && right.kind === "Matrix") {
          return { kind: "Vector", element: promoteNumeric(left.element, right.element)! };
        }
        if (left.kind === "Matrix" && right.kind === "Matrix") {
          return { kind: "Matrix", element: promoteNumeric(left.element, right.element)! };
        }
        if (left.kind === "Vector" && right.kind === "Vector") {
          return promoteNumeric(left.element, right.element)!;
        }
        return fail();
      }

      // True division
      case TokenType.SLASH: {
        const num = promoteNumeric(left, right);
        if (num) return isInteger(num) ? Types.Double : num;

        if (left.kind === "Vector" && isNumeric(right)) {
          const elem = promoteNumeric(left.element, right)!;
          return { kind: "Vector", element: isInteger(elem) ? Types.Double : elem };
        }
        if (left.kind === "Matrix" && isNumeric(right)) {
          const elem = promoteNumeric(left.element, right)!;
          return { kind: "Matrix", element: isInteger(elem) ? Types.Double : elem };
        }
        return fail();
      }

      // Power: numbers and Matrix ** Int
      case TokenType.STAR_STAR: {
        const num = promoteNumeric(left, right);
        if (num) return num;
        if (left.kind === "Matrix" && isInteger(right)) {
          const isComplex =
            left.element.kind === "Primitive" && left.element.name === "Complex";
          return { kind: "Matrix", element: isComplex ? Types.Complex : Types.Double };
        }
        return fail();
      }

      // Integer-only arithmetic & bitwise
      case TokenType.DIV:
      case TokenType.PERCENT:
      case TokenType.AMP:
      case TokenType.PIPE:
      case TokenType.CARET:
      case TokenType.LESS_LESS:
      case TokenType.GREATER_GREATER:
        return promoteInteger(left, right) ?? fail();

      // Vector cross product
      case TokenType.CROSS: {
        if (left.kind === "Vector" && right.kind === "Vector") {
          return { kind: "Vector", element: promoteNumeric(left.element, right.element)! };
        }
        return fail();
      }

      // Set algebra
      case TokenType.UNION:
      case TokenType.INTER:
      case TokenType.BACKSLASH:
        if (left.kind === "Set" && right.kind === "Set" && typeEquals(left.element, right.element)) {
          return left;
        }
        return fail();

      // Ordering
      case TokenType.LESS:
      case TokenType.LESS_EQUAL:
      case TokenType.GREATER:
      case TokenType.GREATER_EQUAL:
        if (isOrderedNumeric(left) && isOrderedNumeric(right)) return Types.Boolean;
        if (
          left.kind === "Primitive" && left.name === "String" &&
          right.kind === "Primitive" && right.name === "String"
        ) {
          return Types.Boolean;
        }
        return fail();

      // Approximate equality (~=)
      case TokenType.TILDE_EQUAL:
        if (
          (isNumeric(left) && isNumeric(right)) ||
          (left.kind === "Vector" && right.kind === "Vector") ||
          (left.kind === "Matrix" && right.kind === "Matrix")
        ) {
          return Types.Boolean;
        }
        return fail();

      // Exact equality
      case TokenType.EQUAL_EQUAL:
      case TokenType.BANG_EQUAL:
        if (
          promoteNumeric(left, right) ||
          (left.kind === "Vector" && right.kind === "Vector") ||
          (left.kind === "Matrix" && right.kind === "Matrix") ||
          isAssignable(left, right, this.isSubclass) ||
          isAssignable(right, left, this.isSubclass)
        ) {
          return Types.Boolean;
        }
        return fail();

      // Logical
      case TokenType.AMP_AMP:
      case TokenType.PIPE_PIPE:
        if (isAssignable(left, Types.Boolean, this.isSubclass) && isAssignable(right, Types.Boolean, this.isSubclass)) {
          return Types.Boolean;
        }
        return fail();

      // Membership
      case TokenType.IN:
        if ((right.kind === "List" || right.kind === "Set" || right.kind === "Deque" || right.kind === "Heap")
          && isAssignable(left, right.element, this.isSubclass)) {
          return Types.Boolean;
        }
        if (right.kind === "Map" && isAssignable(left, right.key, this.isSubclass)) return Types.Boolean;
        if (
          left.kind === "Primitive" && left.name === "String" &&
          right.kind === "Primitive" && right.name === "String"
        ) {
          return Types.Boolean;
        }
        return fail();

      default:
        return fail();
    }
  }

  private checkHomogeneousElements(
    elements: readonly Expr[],
    expectedElem: Type | undefined,
    kind: "List" | "Set",
    token: Token
  ): Type {
    if (expectedElem) {
      for (const el of elements) {
        const elType = this.checkExpr(el, expectedElem);
        if (!isAssignable(elType, expectedElem, this.isSubclass)) {
          throw new TypeCheckError(
            `${kind} element of type '${typeToString(elType)}' is not assignable to '${typeToString(expectedElem)}'.`,
            token
          );
        }
        this.recordCoercion(el, elType, expectedElem);
      }
      return expectedElem;
    }

    let acc: Type | undefined;
    let elTypes: Type[] = [];
    for (const el of elements) {
      const elType = this.checkExpr(el);
      elTypes.push(elType);
      if (!acc) {
        acc = elType;
      } else {
        const merged = commonType(acc, elType, this.isSubclass, this.commonClassAncestor);
        if (!merged) {
          throw new TypeCheckError(
            `Incompatible ${kind} element types: '${typeToString(acc)}' and '${typeToString(elType)}'.`,
            token
          );
        }
        acc = merged;
      }
    }
    for (let i = 0; i < elements.length; i++) {
      this.recordCoercion(elements[i], elTypes[i], acc!);
    }
    return acc!;
  }

  private checkCallArgs(
    args: readonly Expr[],
    expectedParams: readonly Type[],
    label: string,
    token: Token
  ): void {
    if (args.length !== expectedParams.length) {
      throw new TypeCheckError(
        `Expected ${expectedParams.length} argument(s) for '${label}', got ${args.length}.`,
        token
      );
    }
    for (let i = 0; i < args.length; i++) {
      const argType = this.checkExpr(args[i], expectedParams[i]);
      if (!isAssignable(argType, expectedParams[i], this.isSubclass)) {
        throw new TypeCheckError(
          `Argument ${i + 1} of '${label}': cannot assign '${typeToString(argType)}' to '${typeToString(expectedParams[i])}'.`,
          token
        );
      }
      this.recordCoercion(args[i], argType, expectedParams[i]);
    }
  }

  private checkLambda(
    expr: Extract<Expr, { kind: "Lambda" }>,
    expected?: Type
  ): Type {
    const expectedTarget = unwrapOptional(expected);
    const expectedFn = expectedTarget?.kind === "Function" ? expectedTarget : undefined;

    if (expectedFn && expectedFn.params.length !== expr.params.length) {
      throw new TypeCheckError(
        `Lambda expects ${expr.params.length} parameter(s), but context requires ${expectedFn.params.length}.`,
        expr.token
      );
    }

    const paramTypes: Type[] = expr.params.map((p, i) => {
      if (p.typeAnnotation) return this.resolveTypeNode(p.typeAnnotation);
      if (expectedFn) return expectedFn.params[i];
      throw new TypeCheckError(
        `Cannot infer type of lambda parameter '${p.name.lexeme}'; add a type annotation or provide contextual type.`,
        p.name
      );
    });

    const explicitReturn = expr.returnType
      ? this.resolveTypeNode(expr.returnType, true)
      : undefined;
    const targetReturn =
      explicitReturn ??
      (expectedFn && expectedFn.returnType.kind !== "Any"
        ? expectedFn.returnType
        : undefined);
    const declaredThrows = expr.throwsType
      ? this.resolveErrorType(expr.throwsType)
      : undefined;

    const prevScope = this.scope;
    const prevMethodName = this.currentMethodName;
    const prevLoops = this.loopStack;
    const prevTryStack = this.tryCatchStack;
    const prevFinallyDepth = this.inFinallyDepth;

    this.scope = new Scope(prevScope);
    this.currentMethodName = prevMethodName ? "<closure>" : undefined;
    this.loopStack = [];
    this.tryCatchStack = [];
    this.inFinallyDepth = 0;

    const fnCtx: FuncContext = {
      declaredReturn: targetReturn,
      declaredThrows,
      inferredReturns: [],
      unhandledThrows: [],
    };
    this.funcStack.push(fnCtx);

    let bodyType: Type;
    try {
      expr.params.forEach((param, i) => {
        if (param.name.type !== TokenType.UNDERLINE) {
          if (!this.scope.define(param.name.lexeme, { type: paramTypes[i], isConst: true })) {
            throw new TypeCheckError(`Duplicate parameter '${param.name.lexeme}'.`, param.name);
          }
          this.recordHover(
            param.name,
            "parameter",
            `${param.name.lexeme}: ${typeToString(paramTypes[i])}`
          );
        }
      });

      bodyType = this.checkExpr(expr.body, targetReturn);
    } finally {
      this.funcStack.pop();
      this.scope = prevScope;
      this.loopStack = prevLoops;
      this.tryCatchStack = prevTryStack;
      this.inFinallyDepth = prevFinallyDepth;
      this.currentMethodName = prevMethodName;
    }

    let resolvedThrows = declaredThrows;
    if (fnCtx.unhandledThrows.length > 0) {
      let combinedName: string | undefined =
        declaredThrows?.kind === "Class" ? declaredThrows.name : undefined;
      for (const u of fnCtx.unhandledThrows) {
        if (u.type.kind === "Class") {
          combinedName = combinedName
            ? this.commonClassAncestor(combinedName, u.type.name)
            : u.type.name;
        }
      }
      const lcaType: Type = { kind: "Class", name: combinedName ?? "Error" };
      if (declaredThrows) {
        for (const u of fnCtx.unhandledThrows) {
          this.diagnostics.push(
            new TypeCheckError(
              `Unhandled error '${typeToString(u.type)}': lambda only declares 'throws ${typeToString(declaredThrows)}'. Catch it or declare 'throws ${typeToString(lcaType)}'.`,
              u.token
            ).toDiagnostic()
          );
        }
      } else {
        resolvedThrows = lcaType;
      }
    }

    let finalReturn: Type;
    if (targetReturn) {
      if (
        !(targetReturn.kind === "Primitive" && targetReturn.name === "Void" && !explicitReturn)
      ) {
        if (!isAssignable(bodyType, targetReturn, this.isSubclass)) {
          throw new TypeCheckError(
            `Lambda return type '${typeToString(bodyType)}' is not assignable to '${typeToString(targetReturn)}'.`,
            expr.token
          );
        }
        this.recordCoercion(expr.body, bodyType, targetReturn);
      }
      finalReturn = targetReturn;
    } else {
      const allReturns = [...fnCtx.inferredReturns];
      if (!(bodyType.kind === "Primitive" && bodyType.name === "Never")) {
        allReturns.push({ expr: expr.body, type: bodyType });
      }

      finalReturn = Types.Void;
      if (allReturns.length > 0) {
        finalReturn = allReturns[0].type;
        for (let i = 1; i < allReturns.length; i++) {
          const merged = commonType(
            finalReturn,
            allReturns[i].type,
            this.isSubclass,
            this.commonClassAncestor
          );
          if (!merged) {
            throw new TypeCheckError(
              `Incompatible return types in lambda: '${typeToString(finalReturn)}' and '${typeToString(allReturns[i].type)}'.`,
              expr.token
            );
          }
          finalReturn = merged;
        }
      }
      for (const ret of allReturns) {
        if (ret.expr) this.recordCoercion(ret.expr, ret.type, finalReturn);
      }
    }

    return {
      kind: "Function",
      params: paramTypes,
      returnType: finalReturn,
      hasParens: true,
      ...(resolvedThrows ? { throwsType: resolvedThrows } : {}),
    };
  }

  private checkHigherOrderMethodCall(
    objType: Type,
    expr: Extract<Expr, { kind: "FunctionCall" }>,
    expected?: Type
  ): Type | undefined {
    if (expr.object.kind !== "MemberAccess") return undefined;
    const prop = expr.object.name.lexeme;
    const isColl =
      objType.kind === "List" ||
      objType.kind === "Vector" ||
      objType.kind === "Matrix" ||
      objType.kind === "Set";
    if (!isColl) return undefined;

    const builtinInfo = lookupBuiltinMemberInfo(objType, prop);
    if (!builtinInfo) return undefined;

    const elemType = objType.element;
    const checkCallback = (
      cbExpr: Expr,
      expectedParams: readonly Type[],
      expectedRet: Type
    ): Extract<Type, { kind: "Function" }> => {
      const ctxFn: Type = {
        kind: "Function",
        params: expectedParams,
        returnType: expectedRet,
        hasParens: true,
      };
      const cbType = this.checkExpr(cbExpr, ctxFn);
      if (cbType.kind !== "Function") {
        throw new TypeCheckError(
          `Method '${prop}' expects a function callback, got '${typeToString(cbType)}'.`,
          expr.token
        );
      }
      if (cbType.params.length !== expectedParams.length) {
        throw new TypeCheckError(
          `Callback for '${prop}' must take ${expectedParams.length} parameter(s), got ${cbType.params.length}.`,
          expr.token
        );
      }
      for (let i = 0; i < expectedParams.length; i++) {
        if (!isRepresentationSubtype(expectedParams[i], cbType.params[i], this.isSubclass)) {
          throw new TypeCheckError(
            `Callback parameter ${i + 1} of '${prop}' expects '${typeToString(cbType.params[i])}', incompatible with '${typeToString(expectedParams[i])}'.`,
            expr.token
          );
        }
      }
      if (
        expectedRet.kind !== "Any" &&
        !(expectedRet.kind === "Primitive" && expectedRet.name === "Void")
      ) {
        if (!isRepresentationSubtype(cbType.returnType, expectedRet, this.isSubclass)) {
          throw new TypeCheckError(
            `Callback for '${prop}' must return '${typeToString(expectedRet)}', got '${typeToString(cbType.returnType)}'.`,
            expr.token
          );
        }
      }
      if (cbType.throwsType) {
        this.recordThrownError(cbType.throwsType, expr.token);
      }
      return cbType;
    };

    const recordMethodHover = (sig: string): void => {
      this.recordHover(expr.object.kind === "MemberAccess" ? expr.object.name : expr.token, "method", sig, builtinInfo.doc);
    };

    if (prop === "map") {
      if (expr.args.length !== 1) {
        throw new TypeCheckError(`Expected 1 argument for 'map', got ${expr.args.length}.`, expr.token);
      }
      const target = unwrapOptional(expected);
      const expectedOutElem =
        target && target.kind === objType.kind ? target.element : Types.Any;
      const cb = checkCallback(expr.args[0], [elemType], expectedOutElem);
      const outElem = cb.returnType;
      if (outElem.kind === "Primitive" && outElem.name === "Void") {
        throw new TypeCheckError(`Callback for 'map' cannot return 'Void'; use 'forEach' instead.`, expr.token);
      }
      if ((objType.kind === "Vector" || objType.kind === "Matrix") && !isNumeric(outElem)) {
        throw new TypeCheckError(
          `'${objType.kind}.map' callback must return a numeric type, got '${typeToString(outElem)}'.`,
          expr.token
        );
      }
      const ret: Type = { kind: objType.kind, element: outElem };
      if (objType.kind === "Vector" && outElem.kind === "Primitive" && !typeEquals(outElem, elemType)) {
        this.coercions.set(expr, outElem.name as NumericPrimitiveName);
      }
      recordMethodHover(`${typeToString(objType)}.map((${typeToString(elemType)}) -> ${typeToString(outElem)}): ${typeToString(ret)}`);
      return ret;
    }

    if (prop === "flatMap" && objType.kind === "List") {
      if (expr.args.length !== 1) {
        throw new TypeCheckError(`Expected 1 argument for 'flatMap', got ${expr.args.length}.`, expr.token);
      }
      const target = unwrapOptional(expected);
      const expectedOut = target?.kind === "List" ? target : Types.Any;
      const cb = checkCallback(expr.args[0], [elemType], expectedOut);
      if (cb.returnType.kind !== "List") {
        throw new TypeCheckError(
          `Callback for 'flatMap' must return a List, got '${typeToString(cb.returnType)}'.`,
          expr.token
        );
      }
      recordMethodHover(`${typeToString(objType)}.flatMap((${typeToString(elemType)}) -> ${typeToString(cb.returnType)}): ${typeToString(cb.returnType)}`);
      return cb.returnType;
    }

    if (prop === "reduce" && (objType.kind === "List" || objType.kind === "Vector")) {
      if (expr.args.length !== 2) {
        throw new TypeCheckError(`Expected 2 arguments for 'reduce(initial, fn)', got ${expr.args.length}.`, expr.token);
      }
      const expectedNonAny = expected && expected.kind !== "Any" ? expected : undefined;
      const initType = this.checkExpr(expr.args[0], expectedNonAny);
      let accType = initType;
      const accTarget =
        initType.kind === "Primitive" && initType.name === "None"
          ? expectedNonAny
          : unwrapOptional(expectedNonAny);
      if (accTarget && isAssignable(initType, accTarget, this.isSubclass)) {
        accType = accTarget;
        this.recordCoercion(expr.args[0], initType, accType);
      }
      const cb = checkCallback(expr.args[1], [accType, elemType], accType);
      recordMethodHover(`${typeToString(objType)}.reduce(${typeToString(accType)}, (${typeToString(accType)}, ${typeToString(elemType)}) -> ${typeToString(accType)}): ${typeToString(cb.returnType)}`);
      return accType;
    }

    if (prop === "filter" && (objType.kind === "List" || objType.kind === "Vector" || objType.kind === "Set")) {
      if (expr.args.length !== 1) {
        throw new TypeCheckError(`Expected 1 argument for 'filter', got ${expr.args.length}.`, expr.token);
      }
      checkCallback(expr.args[0], [elemType], Types.Boolean);
      recordMethodHover(`${typeToString(objType)}.filter((${typeToString(elemType)}) -> Boolean): ${typeToString(objType)}`);
      return objType;
    }

    if ((prop === "any" || prop === "all") && (objType.kind === "List" || objType.kind === "Vector" || objType.kind === "Set")) {
      if (expr.args.length !== 1) {
        throw new TypeCheckError(`Expected 1 argument for '${prop}', got ${expr.args.length}.`, expr.token);
      }
      checkCallback(expr.args[0], [elemType], Types.Boolean);
      recordMethodHover(`${typeToString(objType)}.${prop}((${typeToString(elemType)}) -> Boolean): Boolean`);
      return Types.Boolean;
    }

    if (prop === "find" && objType.kind === "List") {
      if (expr.args.length !== 1) {
        throw new TypeCheckError(`Expected 1 argument for 'find', got ${expr.args.length}.`, expr.token);
      }
      checkCallback(expr.args[0], [elemType], Types.Boolean);
      const ret = optionalOf(elemType);
      recordMethodHover(`${typeToString(objType)}.find((${typeToString(elemType)}) -> Boolean): ${typeToString(ret)}`);
      return ret;
    }

    if (prop === "forEach" && (objType.kind === "List" || objType.kind === "Vector" || objType.kind === "Set")) {
      if (expr.args.length !== 1) {
        throw new TypeCheckError(`Expected 1 argument for 'forEach', got ${expr.args.length}.`, expr.token);
      }
      checkCallback(expr.args[0], [elemType], Types.Void);
      recordMethodHover(`${typeToString(objType)}.forEach((${typeToString(elemType)}) -> Void): Void`);
      return Types.Void;
    }

    if (prop === "sortedBy" && objType.kind === "List") {
      if (expr.args.length !== 1) {
        throw new TypeCheckError(`Expected 1 argument for 'sortedBy', got ${expr.args.length}.`, expr.token);
      }
      checkCallback(expr.args[0], [elemType, elemType], Types.Boolean);
      recordMethodHover(`${typeToString(objType)}.sortedBy((${typeToString(elemType)}, ${typeToString(elemType)}) -> Boolean): ${typeToString(objType)}`);
      return objType;
    }

    return undefined;
  }

  private makeUnaryCollection(
    kind: "List" | "Set" | "Deque" | "Heap",
    element: Type
  ): Type {
    switch (kind) {
      case "List": return { kind: "List", element };
      case "Set": return { kind: "Set", element };
      case "Deque": return { kind: "Deque", element };
      case "Heap": return { kind: "Heap", element };
    }
  }

  private checkCollectionConstructor(
    expr: Extract<Expr, { kind: "FunctionCall" }>,
    expected?: Type
  ): Type | undefined {
    if (expr.object.kind !== "Identifier") return undefined;
    const name = expr.object.name;
    if (this.scope.lookup(name) || this.classes.has(name)) return undefined;

    if (name === "Map") {
      const target = unwrapOptional(expected);
      if (expr.args.length === 0) {
        if (target?.kind === "Map") return target;
        throw new TypeCheckError("Cannot infer types of empty 'Map()'; add a type annotation.", expr.token);
      }
      if (expr.args.length === 1) {
        const src = this.checkExpr(expr.args[0], target?.kind === "Map" ? target : undefined);
        if (src.kind !== "Map") {
          throw new TypeCheckError(`'Map()' expects a Map argument, got '${typeToString(src)}'.`, expr.token);
        }
        const info = COLLECTION_CONSTRUCTOR_DOCS.get(name);
        if (info) this.recordHover(expr.object.token, "type", info.signature, info.doc);
        return src;
      }
      throw new TypeCheckError(`'Map()' takes at most 1 argument, got ${expr.args.length}.`, expr.token);
    }

    if (name === "List" || name === "Set" || name === "Deque" || name === "Heap") {
      const target = unwrapOptional(expected);
      const expectedElem = target?.kind === name ? target.element : undefined;

      if (expr.args.length === 0) {
        if (expectedElem) return this.makeUnaryCollection(name, expectedElem);
        throw new TypeCheckError(
          `Cannot infer element type of empty '${name}()'; add a type annotation.`,
          expr.token
        );
      }

      if (expr.args.length === 1) {
        const expectedArg: Type | undefined =
          expectedElem && expr.args[0].kind === "ListLit"
            ? { kind: "List", element: expectedElem }
            : undefined;
        const srcType = this.checkExpr(expr.args[0], expectedArg);
        const elemType = this.getIterableElementType(srcType, expr.token);

        if (name === "Heap" && !isOrdered(elemType)) {
          throw new TypeCheckError(
            `Heap element type must be orderable, got '${typeToString(elemType)}'.`,
            expr.token
          );
        }

        const info = COLLECTION_CONSTRUCTOR_DOCS.get(name);
        if (info) this.recordHover(expr.object.token, "type", info.signature, info.doc);
        return this.makeUnaryCollection(name, elemType);
      }

      throw new TypeCheckError(`'${name}()' takes at most 1 argument, got ${expr.args.length}.`, expr.token);
    }

    return undefined;
  }

  private promoteNumericCells(
    cells: readonly Expr[],
    kind: "Vector" | "Matrix",
    token: Token,
    expectedElem?: Type
  ): Type {
    let acc: Type | undefined;
    for (const cell of cells) {
      const cellType = this.checkExpr(cell, expectedElem);
      if (!isNumeric(cellType)) {
        throw new TypeCheckError(
          `${kind} elements must be numeric, got '${typeToString(cellType)}'.`,
          token
        );
      }
      acc = acc ? promoteNumeric(acc, cellType)! : cellType;
    }
    return acc!;
  }

  private inferExpr(expr: Expr, expected?: Type): Type {
    switch (expr.kind) {
      case "IntLit": return Types.Int;
      case "FloatLit": {
        const target = unwrapOptional(expected);
        if (target?.kind === "Primitive" && target.name === "Float") {
          return Types.Float;
        }
        return Types.Double;
      }
      case "ComplexLit": return Types.Complex;
      case "StringLit": return Types.String;
      case "BooleanLit": return Types.Boolean;
      case "NoneLit": return Types.None;
      case "Grouping": return this.checkExpr(expr.expr, expected);

      case "VectorLit": {
        const target = unwrapOptional(expected);
        const expectedElem = target?.kind === "Vector" ? target.element : undefined;
        if (expr.elements.length === 0) {
          if (target?.kind === "Vector") return target;
          return { kind: "Vector", element: Types.Double };
        }
        const element = this.promoteNumericCells(expr.elements, "Vector", expr.token, expectedElem);
        return { kind: "Vector", element };
      }

      case "MatrixLit": {
        const target = unwrapOptional(expected);
        const expectedElem = target?.kind === "Matrix" ? target.element : undefined;
        const element = this.promoteNumericCells(expr.cells, "Matrix", expr.token, expectedElem);
        return { kind: "Matrix", element };
      }

      case "ListLit": {
        const target = unwrapOptional(expected);
        const expectedElem = target?.kind === "List" ? target.element : undefined;

        if (expr.elements.length === 0) {
          if (expectedElem) return { kind: "List", element: expectedElem };
          throw new TypeCheckError(
            "Cannot infer element type of empty list '[]'; add a type annotation.",
            expr.token
          );
        }

        const element = this.checkHomogeneousElements(expr.elements, expectedElem, "List", expr.token);
        return { kind: "List", element };
      }

      case "ListDynamicLit": {
        const target = unwrapOptional(expected);
        const expectedElem = target?.kind === "List" ? target.element : undefined;
        const startType = this.checkExpr(expr.start, expectedElem);
        const endType = this.checkExpr(expr.end, expectedElem);
        const stepType = expr.step ? this.checkExpr(expr.step, expectedElem) : undefined;

        if (
          !isOrderedNumeric(startType) ||
          !isOrderedNumeric(endType) ||
          (stepType && !isOrderedNumeric(stepType))
        ) {
          throw new TypeCheckError(
            "Dynamic list bounds and step must be real numeric types (Int, BigInt, Float, Double).", expr.token
          );
        }

        let element = promoteNumeric(startType, endType)!;
        if (stepType) {
          element = promoteNumeric(element, stepType)!;
        }
        return { kind: "List", element };
      }

      case "SetLit": {
        const target = unwrapOptional(expected);
        const expectedElem = target?.kind === "Set" ? target.element : undefined;

        const element = this.checkHomogeneousElements(expr.elements, expectedElem, "Set", expr.token);
        return { kind: "Set", element };
      }

      case "MapLit": {
        const target = unwrapOptional(expected);
        const expectedKey = target?.kind === "Map" ? target.key : undefined;
        const expectedVal = target?.kind === "Map" ? target.value : undefined;

        let keyType: Type | undefined = expectedKey;
        let keyTypes: Type[] = [];
        let valType: Type | undefined = expectedVal;
        let valTypes: Type[] = [];

        for (const entry of expr.entries) {
          const k = this.checkExpr(entry.key, expectedKey);
          const v = this.checkExpr(entry.value, expectedVal);

          keyTypes.push(k);
          valTypes.push(v);

          if (expectedKey) {
            if (!isAssignable(k, expectedKey, this.isSubclass)) {
              throw new TypeCheckError(
                `Map key of type '${typeToString(k)}' is not assignable to '${typeToString(expectedKey)}'.`,
                expr.token
              );
            }
          } else if (!keyType) {
            keyType = k;
          } else {
            const mergedK = commonType(keyType, k, this.isSubclass, this.commonClassAncestor);
            if (!mergedK) {
              throw new TypeCheckError(
                `Incompatible Map key types: '${typeToString(keyType)}' and '${typeToString(k)}'.`,
                expr.token
              );
            }
            keyType = mergedK;
          }

          if (expectedVal) {
            if (!isAssignable(v, expectedVal, this.isSubclass)) {
              throw new TypeCheckError(
                `Map value of type '${typeToString(v)}' is not assignable to '${typeToString(expectedVal)}'.`,
                expr.token
              );
            }
          } else if (!valType) {
            valType = v;
          } else {
            const mergedV = commonType(valType, v, this.isSubclass, this.commonClassAncestor);
            if (!mergedV) {
              throw new TypeCheckError(
                `Incompatible Map value types: '${typeToString(valType)}' and '${typeToString(v)}'.`,
                expr.token
              );
            }
            valType = mergedV;
          }
        }

        for (let i = 0; i < expr.entries.length; i++) {
          this.recordCoercion(expr.entries[i].key, keyTypes[i], keyType!);
          this.recordCoercion(expr.entries[i].value, valTypes[i], valType!);
        }
        return { kind: "Map", key: keyType!, value: valType! };
      }

      case "Identifier": {
        if (this.completionProbe && expr.name === this.completionProbe) {
          this.probeResult = {
            kind: "identifier",
            symbols: this.snapshotVisibleSymbols(),
            inClass: Boolean(this.currentClass),
            hasSuper: Boolean(this.currentClass?.parent),
            inMethod: Boolean(this.currentMethodName),
          };
          return Types.Any;
        }
        const found = this.scope.lookupWithOwner(expr.name);
        if (!found) {
          throw new TypeCheckError(`Undefined identifier '${expr.name}'.`, expr.token);
        }
        const { entry, owner } = found;
        if (!entry) {
          throw new TypeCheckError(`Undefined identifier '${expr.name}'.`, expr.token);
        }
        if (entry.overloads) {
          const chosen = this.resolveContextualOverload(entry.overloads, expected, expr.name, expr.token);
          if (chosen.returnType === undefined) {
            throw new TypeCheckError(
              `Function '${expr.name}' is referenced before its return type is inferred; add an explicit return type.`,
              expr.token
            );
          }
          if (!chosen.hasParens && chosen.throwsType) {
            this.recordThrownError(chosen.throwsType, expr.token);
          }
          this.resolvedNames.set(expr, chosen.mangledName);
          this.recordHover(expr.token, "function", this.formatOverloadSig(expr.name, chosen), chosen.doc);
          this.recordHoistedRef(`fn:${chosen.mangledName}`, expr.name, owner, expr.token);
          return chosen.hasParens
            ? { kind: "Function", params: chosen.params, returnType: chosen.returnType, throwsType: chosen.throwsType, hasParens: true }
            : chosen.returnType;
        }
        if (entry.type.kind === "Function" && entry.type.hasParens === false && entry.type.throwsType) {
          this.recordThrownError(entry.type.throwsType, expr.token);
        }
        this.recordHover(
          expr.token,
          entry.type.kind === "Function" ? "function" : entry.isConst ? "const" : "variable",
          entry.type.kind === "Function"
            ? `func ${expr.name}: ${typeToString(entry.type)}`
            : `${entry.isConst ? "const" : "let"} ${expr.name}: ${typeToString(entry.type)}`,
          entry.doc
        );
        this.recordVarRead(expr.name, owner);
        if (entry.type.kind === "Function" && entry.type.hasParens === false) {
          return entry.type.returnType;
        }
        return entry.type;
      }

      case "ThisExpr": {
        if (!this.currentClass) {
          throw new TypeCheckError("'this' can only be used inside a class method.", expr.token);
        }
        if (this.initializingFieldOrder !== undefined) {
          throw new TypeCheckError(
            "Cannot use 'this' directly inside a field initializer; only already-initialized fields ('this.field') may be accessed.",
            expr.token
          );
        }
        this.recordHover(expr.token, "class", `this: ${this.currentClass.name}`, this.currentClass.doc);
        return { kind: "Class", name: this.currentClass.name };
      }

      case "SuperAccess": {
        if (this.completionProbe && expr.name.lexeme === this.completionProbe) {
          if (this.currentClass?.parent) {
            this.probeResult = {
              kind: "super",
              parentClass: this.currentClass.parent,
              currentClass: this.currentClass.name,
            };
          }
          return Types.Any;
        }
        if (!this.currentClass || !this.currentMethodName) {
          throw new TypeCheckError("'super' can only be used inside a class method.", expr.token);
        }
        if (!this.currentClass.parent) {
          throw new TypeCheckError(
            `Class '${this.currentClass.name}' has no superclass.`,
            expr.token
          );
        }
        const prop = expr.name.lexeme;
        if (prop === "init") {
          throw new TypeCheckError("Use 'super.init(...)' as a call inside 'init'.", expr.name);
        }
        if (this.lookupInheritedField(this.currentClass.parent, prop)) {
          throw new TypeCheckError(
            `Cannot access field '${prop}' via 'super'; use 'this.${prop}' instead.`,
            expr.name
          );
        }
        const privField = this.lookupField(this.currentClass.parent, prop, true);
        if (privField) {
          throw new TypeCheckError(
            `Cannot access private field '${prop}' of class '${privField.declaringClass}'.`,
            expr.name
          );
        }
        const methods = this.lookupInheritedMethods(this.currentClass.parent, prop);
        if (methods.length === 0) {
          const privMethods = this.lookupMethods(this.currentClass.parent, prop, true);
          if (privMethods.length > 0) {
            throw new TypeCheckError(
              `Cannot access private method '${prop}' of class '${privMethods[0].declaringClass}'.`,
              expr.name
            );
          }
          throw new TypeCheckError(
            `Superclass '${this.currentClass.parent}' has no method '${prop}'.`,
            expr.name
          );
        }
        const chosen = this.resolveContextualOverload(
          methods,
          expected,
          `${this.currentClass.parent}.${prop}`,
          expr.name
        );
        if (chosen.returnType === undefined) {
          throw new TypeCheckError(
            `Method '${prop}' is referenced before its return type is inferred; add an explicit return type.`,
            expr.name
          );
        }
        if (!chosen.hasParens && chosen.throwsType) {
          this.recordThrownError(chosen.throwsType, expr.name);
        }
        this.resolvedNames.set(expr, chosen.mangledName);
        this.recordHover(
          expr.name,
          "method",
          this.formatOverloadSig(`${this.currentClass.parent}.${prop}`, chosen),
          chosen.doc
        );
        return chosen.hasParens
          ? { kind: "Function", params: chosen.params, returnType: chosen.returnType, throwsType: chosen.throwsType, hasParens: true }
          : chosen.returnType;
      }

      case "MemberAccess": {
        if (this.initializingFieldOrder !== undefined && expr.object.kind === "ThisExpr") {
          const clsType: Type = { kind: "Class", name: this.currentClass!.name };
          this.exprTypes.set(expr.object, clsType);
          const field = this.checkThisFieldInInit(expr.name);
          this.resolvedNames.set(expr, field.runtimeName);
          this.recordHover(
            expr.name,
            "field",
            `${this.visPrefix(field.visibility)}${field.isConst ? "const" : "let"} ${this.currentClass!.name}.${expr.name.lexeme}: ${typeToString(field.type)}`,
            field.doc
          );
          return field.type;
        }
        const objType = this.checkExpr(expr.object);
        return this.resolveMemberOnType(objType, expr, expected);
      }

      case "FunctionCall": {
        const builtCollection = this.checkCollectionConstructor(expr, expected);
        if (builtCollection) return builtCollection;

        if (
          expr.object.kind === "Identifier" &&
          !this.scope.lookup(expr.object.name) &&
          this.classes.has(expr.object.name)
        ) {
          const clsName = expr.object.name;
          const initOverloads = this.lookupInitOverloads(clsName);
          const clsInfo = this.classes.get(clsName)!;
          if (this.initStack.length > 0) {
            this.recordHoistedRef(`class:${clsName}`, clsName, this.initStack[0].scope, expr.object.token);
          }
          if (initOverloads.length === 0) {
            this.checkCallArgs(expr.args, [], clsName, expr.token);
            this.resolvedNames.set(expr, "");
            this.recordHover(expr.object.token, "class", `class ${clsName}()`, clsInfo.doc);
          } else {
            const chosen = this.resolveOverload(initOverloads, expr.args, clsName, expr.token);
            this.assertMemberAccessible(
              chosen.visibility,
              chosen.declaringClass,
              clsName,
              "constructor",
              "init",
              expr.token);
            if (chosen.throwsType) this.recordThrownError(chosen.throwsType, expr.token);
            this.resolvedNames.set(expr, chosen.mangledName);
            this.recordHover(expr.object.token, "class", this.formatOverloadSig(clsName, chosen, "class "), chosen.doc ?? clsInfo.doc);
          }
          return { kind: "Class", name: clsName };
        }

        if (expr.object.kind === "Identifier") {
          const found = this.scope.lookupWithOwner(expr.object.name);
          if (found?.entry.overloads) {
            const { entry, owner } = found;
            if (entry?.overloads) {
              const callable = entry.overloads.filter((o) => o.hasParens);
              if (callable.length > 0) {
                const chosen = this.resolveOverload(callable, expr.args, expr.object.name, expr.token);
                if (chosen.returnType === undefined) {
                  throw new TypeCheckError(
                    `Function '${expr.object.name}' is referenced before its return type is inferred; add an explicit return type.`,
                    expr.object.token
                  );
                }
                if (chosen.throwsType) this.recordThrownError(chosen.throwsType, expr.token);
                this.resolvedNames.set(expr.object, chosen.mangledName);
                this.recordHover(expr.object.token, "function", this.formatOverloadSig(expr.object.name, chosen), chosen.doc);
                this.recordHoistedRef(`fn:${chosen.mangledName}`, expr.object.name, owner, expr.object.token);
                return chosen.returnType;
              }
            }
          }
        }

        if (expr.object.kind === "MemberAccess") {
          if (this.initializingFieldOrder !== undefined && expr.object.object.kind === "ThisExpr") {
            const field = this.checkThisFieldInInit(expr.object.name);
            this.exprTypes.set(expr.object.object, { kind: "Class", name: this.currentClass!.name });
            this.resolvedNames.set(expr.object, field.runtimeName);
            if (field.type.kind !== "Function") {
              throw new TypeCheckError(
                `Cannot call value of non-function type '${typeToString(field.type)}'.`,
                expr.token
              );
            }
            if (field.type.throwsType) this.recordThrownError(field.type.throwsType, expr.token);
            this.checkCallArgs(expr.args, field.type.params, expr.object.name.lexeme, expr.token);
            return field.type.returnType;
          }
          const objType = this.checkExpr(expr.object.object);
          const prop = expr.object.name.lexeme;
          const hoResult = this.checkHigherOrderMethodCall(objType, expr, expected);
          if (hoResult) return hoResult;
          if (objType.kind === "Class" && !this.lookupField(objType.name, prop)) {
            const methods = this.lookupMethods(objType.name, prop);
            const callable = methods.filter((m) => m.hasParens);
            if (callable.length > 0) {
              const chosen = this.resolveOverload(
                callable,
                expr.args,
                `${objType.name}.${prop}`,
                expr.token
              );
              this.assertMemberAccessible(
                chosen.visibility,
                chosen.declaringClass,
                objType.name,
                "method",
                prop,
                expr.object.name
              );
              if (chosen.returnType === undefined) {
                throw new TypeCheckError(
                  `Method '${prop}' is referenced before its return type is inferred; add an explicit return type.`,
                  expr.object.name
                );
              }
              if (chosen.throwsType) this.recordThrownError(chosen.throwsType, expr.token);
              this.resolvedNames.set(expr.object, chosen.mangledName);
              this.recordHover(expr.object.name, "method", this.formatOverloadSig(`${objType.name}.${prop}`, chosen), chosen.doc);
              return chosen.returnType;
            }
          }
          const callee = this.resolveMemberOnType(objType, expr.object);
          if (callee.kind !== "Function") {
            throw new TypeCheckError(`Cannot call value of non-function type '${typeToString(callee)}'.`, expr.token);
          }
          if (callee.throwsType) this.recordThrownError(callee.throwsType, expr.token);
          this.checkCallArgs(expr.args, callee.params, prop, expr.token);
          return callee.returnType;
        }

        if (expr.object.kind === "SuperAccess") {
          if (!this.currentClass || !this.currentMethodName) {
            throw new TypeCheckError("'super' can only be used inside a class method.", expr.object.token);
          }
          if (!this.currentClass.parent) {
            throw new TypeCheckError(
              `Class '${this.currentClass.name}' has no superclass.`,
              expr.object.token
            );
          }
          const prop = expr.object.name.lexeme;
          if (prop === "init" && this.currentMethodName !== "init") {
            throw new TypeCheckError("'super.init(...)' can only be called inside 'init'.", expr.object.name);
          }
          if (this.lookupInheritedField(this.currentClass.parent, prop)) {
            throw new TypeCheckError(
              `Cannot access field '${prop}' via 'super'; use 'this.${prop}' instead.`,
              expr.object.name
            );
          }
          const privField = this.lookupField(this.currentClass.parent, prop, true);
          if (privField) {
            throw new TypeCheckError(
              `Cannot access private field '${prop}' of class '${privField.declaringClass}'.`,
              expr.object.name
            );
          }
          const methods =
            prop === "init"
              ? this.lookupInitOverloads(this.currentClass.parent)
              : this.lookupInheritedMethods(this.currentClass.parent, prop);
          const callable = methods.filter((m) => m.hasParens);
          if (callable.length > 0) {
            const chosen = this.resolveOverload(callable, expr.args, `super.${prop}`, expr.token);
            this.assertMemberAccessible(
              chosen.visibility,
              chosen.declaringClass,
              this.currentClass.parent,
              prop === "init" ? "constructor" : "method",
              prop,
              expr.object.name,
              true
            );
            if (chosen.returnType === undefined) {
              throw new TypeCheckError(
                `Method '${prop}' is referenced before its return type is inferred; add an explicit return type.`,
                expr.object.name
              );
            }
            if (chosen.throwsType) this.recordThrownError(chosen.throwsType, expr.token);
            this.resolvedNames.set(expr.object, chosen.mangledName);
            this.recordHover(expr.object.name, "method", this.formatOverloadSig(`${this.currentClass.parent}.${prop}`, chosen), chosen.doc);
            return chosen.returnType;
          }
          const callee = this.checkExpr(expr.object);
          if (callee.kind !== "Function") {
            throw new TypeCheckError(`Cannot call value of non-function type '${typeToString(callee)}'.`, expr.token);
          }
          if (callee.throwsType) this.recordThrownError(callee.throwsType, expr.token);
          this.checkCallArgs(expr.args, callee.params, `super.${prop}`, expr.token);
          return callee.returnType;
        }

        const callee = this.checkExpr(expr.object);
        if (callee.kind !== "Function") {
          throw new TypeCheckError(`Cannot call value of non-function type '${typeToString(callee)}'.`, expr.token);
        }
        if (callee.throwsType) this.recordThrownError(callee.throwsType, expr.token);
        this.checkCallArgs(expr.args, callee.params, "function", expr.token);
        return callee.returnType;
      }

      case "Lambda": {
        return this.checkLambda(expr, expected);
      }

      case "Assign": {
        if (expr.target.kind === "Identifier") {
          const found = this.scope.lookupWithOwner(expr.target.name);
          if (!found) {
            throw new TypeCheckError(`Undefined variable '${expr.target.name}'.`, expr.target.token);
          }
          const { entry, owner } = found;
          if (entry.isConst) {
            throw new TypeCheckError(`Cannot reassign constant '${expr.target.name}'.`, expr.token);
          }
          this.recordVarRead(expr.target.name, owner);
          const valueType = this.checkExpr(expr.value, entry.type);
          if (!isAssignable(valueType, entry.type, this.isSubclass)) {
            throw new TypeCheckError(
              `Cannot assign '${typeToString(valueType)}' to '${typeToString(entry.type)}'.`,
              expr.token
            );
          }
          this.recordCoercion(expr.value, valueType, entry.type);
          this.recordHover(expr.target.token, "variable", `let ${expr.target.name}: ${typeToString(entry.type)}`, entry.doc);
          return entry.type;
        }

        if (expr.target.kind === "Index") {
          const objType = this.checkExpr(expr.target.object);
          if (objType.kind === "Primitive" && objType.name === "String") {
            throw new TypeCheckError("Cannot mutate a String by index.", expr.token);
          }
          this.checkMutableTarget(expr.target.object, "mutate", expr.token);
          const slotType = this.checkExpr(expr.target);
          const valueType = this.checkExpr(expr.value, slotType);
          if (!isAssignable(valueType, slotType, this.isSubclass)) {
            throw new TypeCheckError(
              `Cannot assign '${typeToString(valueType)}' to '${typeToString(slotType)}'.`,
              expr.token
            );
          }
          this.recordCoercion(expr.value, valueType, slotType);
          return slotType;
        }

        if (expr.target.kind === "MemberAccess") {
          const prop = expr.target.name.lexeme;
          let objName: string;
          let field: FieldInfo | undefined;

          if (this.initializingFieldOrder !== undefined && expr.target.object.kind === "ThisExpr") {
            objName = this.currentClass!.name;
            this.exprTypes.set(expr.target.object, { kind: "Class", name: objName });
            field = this.checkThisFieldInInit(expr.target.name);
          } else {
            const objType = this.checkExpr(expr.target.object);
            if (objType.kind !== "Class") {
              throw new TypeCheckError(`Cannot assign to property of non-class type '${typeToString(objType)}'.`, expr.token);
            }
            objName = objType.name;
            field = this.lookupField(objName, prop);
          }

          if (!field) {
            const priv = this.lookupField(objName, prop, true);
            if (priv) {
              throw new TypeCheckError(
                `Cannot access private field '${prop}' of class '${priv.declaringClass}'.`,
                expr.target.name
              );
            }
            throw new TypeCheckError(`Class '${objName}' has no mutable field '${prop}'.`, expr.target.name);
          }
          this.assertMemberAccessible(field.visibility, field.declaringClass, objName, "field", prop, expr.target.name);
          if (field.isConst) {
            throw new TypeCheckError(`Cannot reassign constant field '${prop}'.`, expr.token);
          }
          this.exprTypes.set(expr.target, field.type);
          this.resolvedNames.set(expr.target, field.runtimeName);
          const valueType = this.checkExpr(expr.value, field.type);
          if (!isAssignable(valueType, field.type, this.isSubclass)) {
            throw new TypeCheckError(
              `Cannot assign '${typeToString(valueType)}' to '${typeToString(field.type)}'.`,
              expr.token
            );
          }
          this.recordCoercion(expr.value, valueType, field.type);
          this.recordHover(expr.target.name, "field", `let ${objName}.${prop}: ${typeToString(field.type)}`, field.doc);
          return field.type;
        }
        throw new TypeCheckError(`Assignment to '${expr.target.kind}' is not implemented yet.`, expr.token);
      }

      case "CompoundAssign": {
        const targetType = this.checkAssignTarget(expr.target, expr.token);
        const valueType = this.checkExpr(expr.value);
        const resultType = this.checkBinary(expr.operator, targetType, valueType);
        if (!isAssignable(resultType, targetType, this.isSubclass)) {
          throw new TypeCheckError(
            `Cannot assign result of '${expr.token.lexeme}' ('${typeToString(resultType)}') back to '${typeToString(targetType)}'.`,
            expr.token
          );
        }
        return targetType;
      }

      case "Update": {
        const targetType = this.checkAssignTarget(expr.target, expr.operator);
        if (!isOrderedNumeric(targetType)) {
          throw new TypeCheckError(
            `Operator '${expr.operator.lexeme}' cannot be applied to '${typeToString(targetType)}'.`,
            expr.operator
          );
        }
        return targetType;
      }

      case "Binary": {
        const left = this.checkExpr(expr.left);
        const right = this.checkExpr(expr.right);
        return this.checkBinary(expr.operator, left, right);
      }

      case "ApproxEqual": {
        const left = this.checkExpr(expr.left);
        const right = this.checkExpr(expr.right);
        const tol = this.checkExpr(expr.tolerance);
        if (!isOrderedNumeric(tol)) {
          throw new TypeCheckError(
            `Tolerance for '~=' must be a real numeric type, got '${typeToString(tol)}'.`,
            expr.withinToken
          );
        }
        return this.checkBinary(expr.operator, left, right);
      }

      case "Unary": {
        const passExpected =
          expr.operator.type === TokenType.PLUS || expr.operator.type === TokenType.MINUS
            ? expected
            : undefined;
        const operand = this.checkExpr(expr.operand, passExpected);
        switch (expr.operator.type) {
          case TokenType.PLUS:
          case TokenType.MINUS:
            if (isNumeric(operand) || operand.kind === "Vector" || operand.kind === "Matrix") {
              return operand;
            }
            break;
          case TokenType.BANG:
          case TokenType.NOT:
            if (isAssignable(operand, Types.Boolean, this.isSubclass)) return Types.Boolean;
            break;
          case TokenType.TILDE:
            if (isInteger(operand)) return operand;
            break;
        }
        throw new TypeCheckError(
          `Unary operator '${expr.operator.lexeme}' cannot be applied to '${typeToString(operand)}'.`,
          expr.operator
        );
      }

      case "PostfixUnary": {
        const operand = this.checkExpr(expr.operand);
        if (expr.operator.type === TokenType.BANG && isInteger(operand)) {
          return operand;
        }
        throw new TypeCheckError(
          `Postfix operator '${expr.operator.lexeme}' cannot be applied to '${typeToString(operand)}'.`,
          expr.operator
        );
      }

      case "Index": {
        const objType = this.checkExpr(expr.object);
        const idxTypes = expr.indexes.map((i) => this.checkExpr(i));

        if (objType.kind === "List" || objType.kind === "Deque") {
          if (idxTypes.length !== 1 || !isInteger(idxTypes[0])) {
            throw new TypeCheckError(`${objType.kind} indexing requires a single integer index.`, expr.token);
          }
          return objType.element;
        }

        if (objType.kind === "Map") {
          if (idxTypes.length !== 1 || !isAssignable(idxTypes[0], objType.key, this.isSubclass)) {
            throw new TypeCheckError(
              `Map key must be assignable to '${typeToString(objType.key)}'.`,
              expr.token
            );
          }
          this.recordCoercion(expr.indexes[0], idxTypes[0], objType.key);
          return objType.value;
        }

        if (objType.kind === "Primitive" && objType.name === "String") {
          if (idxTypes.length !== 1 || !isInteger(idxTypes[0])) {
            throw new TypeCheckError("String indexing requires a single integer index.", expr.token);
          }
          return Types.String;
        }

        if (objType.kind === "Vector") {
          if (idxTypes.length !== 1 || !isInteger(idxTypes[0])) {
            throw new TypeCheckError("Vector indexing requires a single integer index.", expr.token);
          }
          return objType.element;
        }

        if (objType.kind === "Matrix") {
          if (idxTypes.length === 1 && isInteger(idxTypes[0])) {
            return { kind: "Vector", element: objType.element };
          }
          if (idxTypes.length === 2 && isInteger(idxTypes[0]) && isInteger(idxTypes[1])) {
            return objType.element;
          }
          throw new TypeCheckError("Matrix indexing requires 1 or 2 integer indexes.", expr.token);
        }

        throw new TypeCheckError(`Cannot index into type '${typeToString(objType)}'.`, expr.token);
      }

      case "Slicing": {
        const objType = this.checkExpr(expr.object);
        if (expr.start && !isInteger(this.checkExpr(expr.start))) {
          throw new TypeCheckError("Slice start index must be an integer.", expr.token);
        }
        if (expr.end && !isInteger(this.checkExpr(expr.end))) {
          throw new TypeCheckError("Slice end index must be an integer.", expr.token);
        }

        if (
          objType.kind === "List" ||
          objType.kind === "Vector" ||
          (objType.kind === "Primitive" && objType.name === "String")
        ) {
          return objType;
        }

        throw new TypeCheckError(`Cannot slice type '${typeToString(objType)}'.`, expr.token);
      }

      case "Block": {
        const target = unwrapOptional(expected);

        if (expr.statements.length === 0 && !expr.returnExpr && !expr.unreachable) {
          if (target?.kind === "Map" || target?.kind === "Set") {
            return target;
          }
          return Types.Void;
        }

        if (expr.unreachable && expr.unreachable.length > 0) {
          throw new TypeCheckError("Unreachable code detected in block.", expr.token);
        }

        const prevScope = this.scope;
        this.scope = new Scope(prevScope);
        const blockTracker = this.createInitTracker(this.scope);
        this.initStack.push(blockTracker);
        try {
          for (const stmt of expr.statements) {
            if (stmt.kind === "FuncDecl") {
              this.hoistFuncSignature(stmt);
            }
          }
          for (let i = 0; i < expr.statements.length; i++) {
            blockTracker.currentIndex = i;
            this.capture(() => this.checkStmt(expr.statements[i]));
          }

          const last = expr.statements[expr.statements.length - 1];
          if (
            last?.kind === "ReturnStmt" ||
            last?.kind === "BreakStmt" ||
            last?.kind === "ContinueStmt" ||
            last?.kind === "ThrowStmt"
          ) {
            this.validateInitOrder(blockTracker);
            return Types.Never;
          }

          blockTracker.currentIndex = expr.statements.length;
          const result = expr.returnExpr ? this.checkExpr(expr.returnExpr, expected) : Types.Void;
          this.validateInitOrder(blockTracker);
          return result;
        } finally {
          this.initStack.pop();
          this.scope = prevScope;
        }
      }

      case "If": {
        const condType = this.checkExpr(expr.condition, Types.Boolean);
        if (!isAssignable(condType, Types.Boolean, this.isSubclass)) {
          throw new TypeCheckError(
            `Condition of 'if' must be Boolean, got '${typeToString(condType)}'.`,
            expr.token
          );
        }

        const successType = this.checkExpr(expr.success, expected);
        if (!expr.fail) return Types.Void;

        const failType = this.checkExpr(expr.fail, expected ?? successType);
        const merged = commonType(successType, failType, this.isSubclass, this.commonClassAncestor);
        if (!merged) {
          throw new TypeCheckError(
            `Incompatible 'if' branch types: '${typeToString(successType)}' vs '${typeToString(failType)}'.`,
            expr.token
          );
        }
        this.recordCoercion(expr.success, successType, merged);
        this.recordCoercion(expr.fail, failType, merged);
        return merged;
      }

      case "While": {
        const condType = this.checkExpr(expr.condition, Types.Boolean);
        if (!isAssignable(condType, Types.Boolean, this.isSubclass)) {
          throw new TypeCheckError(
            `Condition of 'while' must be Boolean, got '${typeToString(condType)}'.`,
            expr.token
          );
        }

        const loop: LoopContext = {
          expectedValue: unwrapOptional(expected),
          breaks: [],
          hasBareBreak: false,
          finallyDepth: this.inFinallyDepth,
        };
        this.loopStack.push(loop);
        try {
          this.checkExpr(expr.block);
        } finally {
          this.loopStack.pop();
        }

        return this.resolveLoopType(loop, expr.token);
      }

      case "For": {
        const iterableType = this.checkExpr(expr.expr);
        const elemType = this.getIterableElementType(iterableType, expr.token);

        const prevScope = this.scope;
        this.scope = new Scope(prevScope);
        const loop: LoopContext = {
          expectedValue: unwrapOptional(expected),
          breaks: [],
          hasBareBreak: false,
          finallyDepth: this.inFinallyDepth,
        };
        this.loopStack.push(loop);

        try {
          if (expr.identifier.type !== TokenType.UNDERLINE) {
            this.scope.define(expr.identifier.lexeme, { type: elemType, isConst: true });
            this.recordHover(expr.identifier, "variable", `const ${expr.identifier.lexeme}: ${typeToString(elemType)}`);
          }
          this.checkExpr(expr.block);
        } finally {
          this.loopStack.pop();
          this.scope = prevScope;
        }

        return this.resolveLoopType(loop, expr.token);
      }

      case "Match": {
        const subjectType = this.checkExpr(expr.expr);
        if (expr.arms.length === 0) return Types.Void;

        let resultType: Type | undefined;

        const armResults: Array<{ expr: Expr; type: Type }> = [];

        for (const arm of expr.arms) {
          for (const pat of arm.patterns) {
            if (pat.kind === "Wildcard") {
              this.exprTypes.set(pat, subjectType);
              continue;
            }

            const patType = this.checkExpr(pat, subjectType);
            if (!isAssignable(patType, subjectType, this.isSubclass)) {
              throw new TypeCheckError(
                `Pattern of type '${typeToString(patType)}' cannot match value of type '${typeToString(subjectType)}'.`,
                expr.token
              );
            }
          }

          const armType = this.checkExpr(arm.success, expected);
          armResults.push({ expr: arm.success, type: armType });
          if (!resultType) {
            resultType = armType;
          } else {
            const merged = commonType(resultType, armType, this.isSubclass, this.commonClassAncestor);
            if (!merged) {
              throw new TypeCheckError(
                `Incompatible 'match' arm types: '${typeToString(resultType)}' and '${typeToString(armType)}'.`,
                expr.token
              );
            }
            resultType = merged;
          }
        }

        if (!resultType) return Types.Void;

        const exhaustive = this.isMatchExhaustive(subjectType, expr.arms);
        if (!exhaustive) {
          if (
            resultType.kind === "Primitive" &&
            (resultType.name === "Void" || resultType.name === "Never")
          ) {
            return Types.Void;
          }
          throw new TypeCheckError(
            "Non-exhaustive 'match' expression producing a value; add a wildcard '_' arm.",
            expr.token
          );
        }

        for (const arm of armResults) {
          this.recordCoercion(arm.expr, arm.type, resultType);
        }

        return resultType;
      }

      case "Try": {
        const catchErrorTypes: Type[] = [];
        for (const arm of expr.catches) {
          const errType: Type = arm.errorType
            ? this.resolveErrorType(arm.errorType)
            : { kind: "Class", name: "Error" };

          if (catchErrorTypes.some((prev) => this.isErrorCovered(errType, prev))) {
            throw new TypeCheckError(
              `Unreachable catch arm for '${typeToString(errType)}': already covered by an earlier catch arm.`,
              arm.token
            );
          }
          catchErrorTypes.push(errType);
        }

        this.tryCatchStack.push(catchErrorTypes);
        let tryType: Type;
        try {
          tryType = this.checkExpr(expr.body, expected);
        } finally {
          this.tryCatchStack.pop();
        }

        const branchResults: Array<{ expr: Expr; type: Type }> = [
          { expr: expr.body, type: tryType },
        ];
        let merged: Type = tryType;

        for (let i = 0; i < expr.catches.length; i++) {
          const arm = expr.catches[i];
          const errType = catchErrorTypes[i];
          const prevScope = this.scope;
          this.scope = new Scope(prevScope);
          let armType: Type;
          try {
            if (arm.binding) {
              this.scope.define(arm.binding.lexeme, { type: errType, isConst: true });
              this.recordHover(
                arm.binding,
                "variable",
                `const ${arm.binding.lexeme}: ${typeToString(errType)}`
              );
            }
            armType = this.checkExpr(arm.body, expected ?? merged);
          } finally {
            this.scope = prevScope;
          }

          branchResults.push({ expr: arm.body, type: armType });
          const next = commonType(merged, armType, this.isSubclass, this.commonClassAncestor);
          if (!next) {
            throw new TypeCheckError(
              `Incompatible 'try' / 'catch' branch types: '${typeToString(merged)}' and '${typeToString(armType)}'.`,
              arm.token
            );
          }
          merged = next;
        }

        for (const br of branchResults) {
          this.recordCoercion(br.expr, br.type, merged);
        }

        if (expr.finallyBlock) {
          this.inFinallyDepth++;
          try {
            this.checkExpr(expr.finallyBlock);
          } finally {
            this.inFinallyDepth--;
          }
        }

        return merged;
      }

      case "Wildcard": {
        throw new TypeCheckError(
          "Wildcard '_' can only be used in 'match' patterns or 'for' loop bindings.",
          expr.token
        );
      }

      default: {
        const _exhaustive: never = expr;
        throw new TypeCheckError(`Unhandled expression kind: ${(_exhaustive as Expr).kind}`);
      }
    }
  }

  private resolveTypeNode(node: TypeNode, allowVoid = false): Type {
    let base: Type;

    if (node.kind === "FuncType") {
      base = {
        kind: "Function",
        params: node.params.map((p) => this.resolveTypeNode(p)),
        returnType: this.resolveTypeNode(node.returnType, true),
        ...(node.throwsType ? { throwsType: this.resolveErrorType(node.throwsType) } : {}),
      };
    } else {
      const params = node.typeParams ?? [];
      switch (node.name.type) {
        case TokenType.TYPE_INT: base = Types.Int; break;
        case TokenType.TYPE_BIGINT: base = Types.BigInt; break;
        case TokenType.TYPE_FLOAT: base = Types.Float; break;
        case TokenType.TYPE_DOUBLE: base = Types.Double; break;
        case TokenType.TYPE_COMPLEX: base = Types.Complex; break;
        case TokenType.TYPE_BOOLEAN: base = Types.Boolean; break;
        case TokenType.TYPE_STRING: base = Types.String; break;
        case TokenType.NONE: base = Types.None; break;
        case TokenType.TYPE_VECTOR:
        case TokenType.TYPE_MATRIX: {
          const kind = node.name.type === TokenType.TYPE_VECTOR ? "Vector" : "Matrix";
          if (params.length === 0) {
            base = { kind, element: Types.Double };
          } else if (params.length === 1) {
            const elem = this.resolveTypeNode(params[0]);
            if (!isNumeric(elem)) {
              throw new TypeCheckError(
                `${kind} element type must be numeric, got '${typeToString(elem)}'.`,
                node.name
              );
            }
            base = { kind, element: elem };
          } else {
            throw new TypeCheckError(`${kind} takes at most 1 type parameter.`, node.name);
          }
          break;
        }

        case TokenType.TYPE_LIST:
          if (params.length !== 1) throw new TypeCheckError("List requires 1 type parameter.", node.name);
          base = { kind: "List", element: this.resolveTypeNode(params[0]) };
          break;

        case TokenType.TYPE_SET:
          if (params.length !== 1) throw new TypeCheckError("Set requires 1 type parameter.", node.name);
          base = { kind: "Set", element: this.resolveTypeNode(params[0]) };
          break;

        case TokenType.TYPE_DEQUE:
          if (params.length !== 1) throw new TypeCheckError("Deque requires 1 type parameter.", node.name);
          base = { kind: "Deque", element: this.resolveTypeNode(params[0]) };
          break;

        case TokenType.TYPE_HEAP: {
          if (params.length !== 1) throw new TypeCheckError("Heap requires 1 type parameter.", node.name);
          const elem = this.resolveTypeNode(params[0]);
          if (!isOrdered(elem)) {
            throw new TypeCheckError(
              `Heap element type must be orderable, got '${typeToString(elem)}'.`,
              node.name
            );
          }
          base = { kind: "Heap", element: elem };
          break;
        }

        case TokenType.TYPE_MAP:
          if (params.length !== 2) throw new TypeCheckError("Map requires 2 type parameters.", node.name);
          base = {
            kind: "Map",
            key: this.resolveTypeNode(params[0]),
            value: this.resolveTypeNode(params[1]),
          };
          break;

        case TokenType.TYPE_VOID:
          if (!allowVoid) {
            throw new TypeCheckError(
              "'Void' can only be used as a function return type.",
              node.name
            );
          }
          if (node.optional) {
            throw new TypeCheckError("'Void' cannot be optional ('Void?').", node.name);
          }
          base = Types.Void;
          break;

        case TokenType.IDENT:
          if (this.completionProbe && node.name.lexeme === this.completionProbe) {
            this.probeResult = { kind: "type", allowVoid };
            return Types.Any;
          }
          if (!this.classes.has(node.name.lexeme)) throw new TypeCheckError(`Unknown type '${node.name.lexeme}'.`, node.name);
          const cls = this.classes.get(node.name.lexeme)!;
          this.recordHover(
            node.name,
            "class",
            `class ${cls.name}${cls.parent ? ` inherits ${cls.parent}` : ""}`,
            cls.doc
          );
          base = { kind: "Class", name: node.name.lexeme };
          break;

        default:
          throw new TypeCheckError(`Unknown type '${node.name.lexeme}'.`, node.name);
      }
      if (node.name.type !== TokenType.IDENT) {
        const typeDoc = BUILTIN_TYPE_DOCS.get(node.name.lexeme);
        if (typeDoc) {
          this.recordHover(node.name, "type", `type ${typeToString(base)}`, typeDoc);
        }
      }
    }

    return node.optional ? optionalOf(base) : base;
  }

  private resolveLoopType(loop: LoopContext, token: Token): Type {
    if (loop.breaks.length === 0) {
      return Types.Void;
    }

    if (loop.hasBareBreak) {
      throw new TypeCheckError(
        "Cannot mix bare 'break;' and 'break <value>;' in the same loop.",
        token
      );
    }

    let merged = loop.breaks[0].type;
    for (let i = 1; i < loop.breaks.length; i++) {
      const next = commonType(merged, loop.breaks[i].type, this.isSubclass, this.commonClassAncestor);
      if (!next) {
        throw new TypeCheckError(
          `Incompatible 'break' value types in loop: '${typeToString(merged)}' and '${typeToString(loop.breaks[i].type)}'.`,
          token
        );
      }
      merged = next;
    }

    for (const b of loop.breaks) {
      this.recordCoercion(b.expr, b.type, merged);
    }

    return optionalOf(merged);
  }

  private getIterableElementType(iterable: Type, token: Token): Type {
    switch (iterable.kind) {
      case "List":
      case "Set":
      case "Deque":
      case "Heap":
      case "Vector":
        return iterable.element;
      case "Matrix":
        return { kind: "Vector", element: iterable.element };
      case "Map":
        return iterable.key;
      case "Primitive":
        if (iterable.name === "String") return Types.String;
        break;
    }

    throw new TypeCheckError(
      `Type '${typeToString(iterable)}' is not iterable in a 'for' loop.`,
      token
    );
  }

  private isMatchExhaustive(
    subjectType: Type,
    arms: readonly { readonly patterns: readonly Expr[]; readonly success: Expr }[]
  ): boolean {
    let hasTrue = false;
    let hasFalse = false;

    for (const arm of arms) {
      for (const pat of arm.patterns) {
        if (pat.kind === "Wildcard") return true;
        if (pat.kind === "BooleanLit") {
          if (pat.value) hasTrue = true;
          else hasFalse = true;
        }
      }
    }

    return (
      subjectType.kind === "Primitive" &&
      subjectType.name === "Boolean" &&
      hasTrue &&
      hasFalse
    );
  }

  private isSubclass = (sub: string, sup: string): boolean => {
    let curr = this.classes.get(sub)?.parent;
    while (curr) {
      if (curr === sup) return true;
      curr = this.classes.get(curr)?.parent;
    }
    return false;
  };

  private lookupField(
    className: string,
    fieldName: string,
    includeForeignPrivate = false
  ): FieldInfo | undefined {
    let curr: string | undefined = className;
    while (curr) {
      const cls = this.classes.get(curr);
      const field = cls?.fields.get(fieldName);
      if (field) {
        if (
          includeForeignPrivate ||
          field.visibility !== "private" ||
          this.currentClass?.name === curr
        ) {
          return field;
        }
      }
      curr = cls?.parent;
    }
    return undefined;
  }

  private lookupInheritedField(parentName: string, fieldName: string): FieldInfo | undefined {
    let curr: string | undefined = parentName;
    while (curr) {
      const cls = this.classes.get(curr);
      const field = cls?.fields.get(fieldName);
      if (field && field.visibility !== "private") return field;
      curr = cls?.parent;
    }
    return undefined;
  }

  private isAtLeastAsSpecific(a: FuncOverload, b: FuncOverload): boolean {
    return a.params.every((p, i) => isAssignable(p, b.params[i], this.isSubclass));
  }

  private resolveOverload<T extends FuncOverload>(
    candidates: readonly T[],
    args: readonly Expr[],
    label: string,
    token: Token
  ): T {
    const arityMatches = candidates.filter((c) => c.params.length === args.length);
    if (arityMatches.length === 0) {
      const sigs = candidates
        .map((c) => `${label}(${c.params.map(typeToString).join(", ")})`)
        .join(" | ");
      throw new TypeCheckError(
        `No overload of '${label}' takes ${args.length} argument(s). Available: ${sigs}`,
        token
      );
    }

    if (arityMatches.length === 1) {
      const only = arityMatches[0];
      this.checkCallArgs(args, only.params, label, token);
      return only;
    }

    const argTypes = args.map((arg, i) => {
      const firstParam = arityMatches[0].params[i];
      const sharedExpected = arityMatches.every((c) => typeEquals(c.params[i], firstParam))
        ? firstParam
        : undefined;
      return this.checkExpr(arg, sharedExpected);
    });

    const viable = arityMatches.filter((c) =>
      argTypes.every((argT, i) => isAssignable(argT, c.params[i], this.isSubclass))
    );

    if (viable.length === 0) {
      const got = argTypes.map(typeToString).join(", ");
      const sigs = arityMatches
        .map((c) => `(${c.params.map(typeToString).join(", ")})`)
        .join(" | ");
      throw new TypeCheckError(
        `No matching overload for '${label}(${got})'. Candidates: ${sigs}`,
        token
      );
    }

    let chosen: T | undefined;
    if (viable.length === 1) {
      chosen = viable[0];
    } else {
      const best = viable.filter((cand) =>
        viable.every(
          (other) =>
            other === cand ||
            (this.isAtLeastAsSpecific(cand, other) && !this.isAtLeastAsSpecific(other, cand))
        )
      );
      if (best.length === 1) chosen = best[0];
    }

    if (!chosen) {
      const got = argTypes.map(typeToString).join(", ");
      const sigs = viable
        .map((c) => `(${c.params.map(typeToString).join(", ")})`)
        .join(" | ");
      throw new TypeCheckError(
        `Ambiguous call to '${label}(${got})'. Matching overloads: ${sigs}`,
        token
      );
    }

    for (let i = 0; i < args.length; i++) {
      this.recordCoercion(args[i], argTypes[i], chosen.params[i]);
    }
    return chosen;
  }

  private resolveContextualOverload<T extends FuncOverload>(
    candidates: readonly T[],
    expected: Type | undefined,
    label: string,
    token: Token
  ): T {
    if (candidates.length === 1) return candidates[0];

    const target = unwrapOptional(expected);
    if (target?.kind === "Function") {
      const exact = candidates.filter(
        (c) =>
          c.hasParens &&
          paramsEqual(c.params, target.params) &&
          c.returnType !== undefined &&
          isAssignable(c.returnType, target.returnType, this.isSubclass) &&
          isThrowsCompatible(c.throwsType, target.throwsType, this.isSubclass)
      );
      if (exact.length === 1) return exact[0];
    }

    throw new TypeCheckError(
      `Ambiguous reference to overloaded '${label}'; add a function type annotation or call it directly.`,
      token
    );
  }

  private lookupMethods(
    className: string,
    methodName: string,
    includeForeignPrivate = false
  ): MethodInfo[] {
    const collected: MethodInfo[] = [];
    let curr: string | undefined = className;
    while (curr) {
      const cls = this.classes.get(curr);
      const list = cls?.methods.get(methodName);
      if (list) {
        for (const m of list) {
          if (
            !includeForeignPrivate &&
            m.visibility === "private" &&
            this.currentClass?.name !== curr
          ) {
            continue;
          }
          if (!collected.some((existing) => paramsEqual(existing.params, m.params))) {
            collected.push(m);
          }
        }
      }
      curr = cls?.parent;
    }
    return collected;
  }

  private lookupInheritedMethods(parentName: string, methodName: string): MethodInfo[] {
    const collected: MethodInfo[] = [];
    let curr: string | undefined = parentName;
    while (curr) {
      const cls = this.classes.get(curr);
      const list = cls?.methods.get(methodName);
      if (list) {
        for (const m of list) {
          if (m.visibility === "private") continue;
          if (!collected.some((existing) => paramsEqual(existing.params, m.params))) {
            collected.push(m);
          }
        }
      }
      curr = cls?.parent;
    }
    return collected;
  }

  private lookupInitOverloads(className: string): MethodInfo[] {
    let curr: string | undefined = className;
    while (curr) {
      const cls = this.classes.get(curr);
      const inits = cls?.methods.get("init");
      if (inits && inits.length > 0) return inits;
      curr = cls?.parent;
    }
    return [];
  }

  private resolveMemberOnType(
    objType: Type,
    expr: Extract<Expr, { kind: "MemberAccess" }>,
    expected?: Type
  ): Type {
    const prop = expr.name.lexeme;
    if (this.completionProbe && prop === this.completionProbe) {
      this.probeResult = { kind: "member", objType, currentClass: this.currentClass?.name };
      return Types.Any;
    }

    if (objType.kind === "Class") {
      const field = this.lookupField(objType.name, prop);
      if (field) {
        this.assertMemberAccessible(field.visibility, field.declaringClass, objType.name, "field", prop, expr.name);
        this.resolvedNames.set(expr, field.runtimeName);
        this.recordHover(expr.name, "field", `${this.visPrefix(field.visibility)}${field.isConst ? "const" : "let"} ${objType.name}.${prop}: ${typeToString(field.type)}`, field.doc);
        return field.type;
      }

      const methods = this.lookupMethods(objType.name, prop);
      if (methods.length > 0) {
        const chosen = this.resolveContextualOverload(methods, expected, `${objType.name}.${prop}`, expr.name);
        this.assertMemberAccessible(chosen.visibility, chosen.declaringClass, objType.name, "method", prop, expr.name);
        if (chosen.returnType === undefined) {
          throw new TypeCheckError(
            `Method '${prop}' is referenced before its return type is inferred; add an explicit return type.`,
            expr.name
          );
        }
        if (!chosen.hasParens && chosen.throwsType) {
          this.recordThrownError(chosen.throwsType, expr.name);
        }
        this.resolvedNames.set(expr, chosen.mangledName);
        this.recordHover(expr.name, "method", this.formatOverloadSig(`${objType.name}.${prop}`, chosen), chosen.doc);
        return chosen.hasParens
          ? { kind: "Function", params: chosen.params, returnType: chosen.returnType, throwsType: chosen.throwsType, hasParens: true }
          : chosen.returnType;
      }

      const classBuiltinInfo = lookupBuiltinMemberInfo(objType, prop);
      if (classBuiltinInfo) {
        this.recordHover(
          expr.name,
          classBuiltinInfo.type.kind === "Function" ? "method" : "property",
          `${typeToString(objType)}.${prop}: ${typeToString(classBuiltinInfo.type)}`,
          classBuiltinInfo.doc

        )
        return classBuiltinInfo.type;
      }

      const privateField = this.lookupField(objType.name, prop, true);
      if (privateField) {
        throw new TypeCheckError(
          `Cannot access private field '${prop}' of class '${privateField.declaringClass}'.`,
          expr.name
        );
      }

      const privateMethods = this.lookupMethods(objType.name, prop, true);
      if (privateMethods.length > 0) {
        throw new TypeCheckError(
          `Cannot access private method '${prop}' of class '${privateMethods[0].declaringClass}'.`,
          expr.name
        );
      }
      throw new TypeCheckError(`Class '${objType.name}' has no field or method '${prop}'.`, expr.name);
    }

    const builtinInfo = lookupBuiltinMemberInfo(objType, prop);
    if (builtinInfo) {
      if (builtinInfo.mutating) {
        this.checkMutableTarget(expr.object, `call mutating method '${prop}' on`, expr.name);
      }
      this.recordHover(
        expr.name,
        builtinInfo.type.kind === "Function" ? "method" : "property",
        `${typeToString(objType)}.${prop}: ${typeToString(builtinInfo.type)}`,
        builtinInfo.doc
      );
      if (
        (prop === "map" || prop === "flatMap" || prop === "reduce") &&
        (objType.kind === "List" || objType.kind === "Vector" || objType.kind === "Matrix" || objType.kind === "Set")
      ) {
        throw new TypeCheckError(
          `Generic method '${prop}' must be called directly (e.g. 'xs.${prop}(...)').`,
          expr.name
        );
      }
      return builtinInfo.type;
    }

    throw new TypeCheckError(`Type '${typeToString(objType)}' has no property or method '${prop}'.`, expr.name);
  }

  public getClasses(): ReadonlyMap<string, ClassInfo> {
    return this.classes;
  }

  public getTopLevelSymbols(): ReadonlyMap<string, SymbolEntry> {
    return new Map(this.scope.entries());
  }

  public getClassFields(className: string, fromClass?: string): Map<string, FieldInfo> {
    const result = new Map<string, FieldInfo>();
    let curr: string | undefined = className;
    while (curr) {
      const cls = this.classes.get(curr);
      if (cls) {
        for (const [name, info] of cls.fields) {
          if (
            !result.has(name) &&
            this.isMemberAccessible(info.visibility, info.declaringClass, className, fromClass)
          ) {
            result.set(name, info);
          }
        }
      }
      curr = cls?.parent;
    }
    return result;
  }

  public getClassMethods(
    className: string,
    fromClass?: string,
    isSuper = false
  ): Map<string, MethodInfo[]> {
    const result = new Map<string, MethodInfo[]>();
    let curr: string | undefined = className;
    while (curr) {
      const cls = this.classes.get(curr);
      if (cls) {
        for (const [name, overloads] of cls.methods) {
          const list = result.get(name) ?? [];
          for (const m of overloads) {
            if (
              !this.isMemberAccessible(m.visibility, m.declaringClass, className, fromClass, isSuper)
            ) {
              continue;
            }
            if (!list.some((existing) => paramsEqual(existing.params, m.params))) {
              list.push(m);
            }
          }
          if (list.length > 0) result.set(name, list);
        }
      }
      curr = cls?.parent;
    }
    return result;
  }

  private snapshotVisibleSymbols(): Map<string, SymbolEntry> {
    const result = new Map<string, SymbolEntry>();
    let curr: Scope | undefined = this.scope;
    while (curr) {
      for (const [name, entry] of curr.entries()) {
        if (!result.has(name)) result.set(name, entry);
      }
      curr = curr.parent;
    }
    return result;
  }

  private formatOverloadSig(name: string, ov: FuncOverload, prefix = "func "): string {
    const params = ov.hasParens ? `(${ov.params.map(typeToString).join(", ")})` : "";
    const ret = ov.returnType ? `: ${typeToString(ov.returnType)}` : "";
    const thr = ov.throwsType ? ` throws ${typeToString(ov.throwsType)}` : "";
    return `${prefix}${name}${params}${ret}${thr}`;
  }

  private recordHover(token: Token, kind: SymbolKind, signature: string, doc?: string): void {
    if (!this.collectIntelliSense) return;
    this.hoverEntries.push({
      line: token.line,
      column: token.column,
      length: Math.max(1, token.lexeme.length),
      kind,
      signature,
      ...(doc ? { doc } : {}),
    });
  }

  private recordCoercion(expr: Expr, from: Type, to: Type): void {
    const fromBase = unwrapOptional(from);
    const toBase = unwrapOptional(to);
    if (!fromBase || !toBase) return;

    if (isNumeric(fromBase) && isNumeric(toBase) && !typeEquals(fromBase, toBase)) {
      if (toBase.kind === "Primitive") {
        this.coercions.set(expr, toBase.name as NumericPrimitiveName);
      }
      return;
    }

    if (
      (fromBase.kind === "Vector" && toBase.kind === "Vector") ||
      (fromBase.kind === "Matrix" && toBase.kind === "Matrix")
    ) {
      if (!typeEquals(fromBase.element, toBase.element) && toBase.element.kind === "Primitive") {
        this.coercions.set(expr, toBase.element.name as NumericPrimitiveName);
      }
    }
  }

  private recordThrownError(errType: Type, token: Token): void {
    // Covered by an enclosing `try / catch` inside the current function/scope?
    for (let i = this.tryCatchStack.length - 1; i >= 0; i--) {
      if (this.tryCatchStack[i].some((ct) => this.isErrorCovered(errType, ct))) {
        return;
      }
    }

    const fn = this.funcStack[this.funcStack.length - 1];
    if (fn) {
      if (!isThrowsCompatible(errType, fn.declaredThrows, this.isSubclass)) {
        fn.unhandledThrows.push({ type: errType, token });
      }
      return;
    }

    // Inside a field initializer (cannot declare `throws`)
    if (this.initializingFieldOrder !== undefined) {
      throw new TypeCheckError(
        `Unhandled error '${typeToString(errType)}' in field initializer; catch it with 'try / catch' or move initialization into 'init()'.`,
        token
      );
    }

    // Top-level scripts & REPL allow uncaught throws
  }

  private createInitTracker(scope: Scope): InitTracker {
    return {
      scope,
      currentIndex: 0,
      varIndex: new Map(),
      varNameByIndex: new Map(),
      captures: new Map(),
      deps: new Map(),
      refSites: [],
    };
  }

  private findTracker(scope: Scope): InitTracker | undefined {
    for (let i = this.initStack.length - 1; i >= 0; i--) {
      if (this.initStack[i].scope === scope) return this.initStack[i];
    }
    return undefined;
  }

  private recordVarRead(name: string, owner: Scope): void {
    const tracker = this.findTracker(owner);
    if (!tracker) return;
    const vIdx = tracker.varIndex.get(name);
    if (vIdx === undefined) return;

    for (const enc of this.enclosingHoisted) {
      if (enc.tracker === tracker) {
        let set = tracker.captures.get(enc.key);
        if (!set) {
          set = new Set();
          tracker.captures.set(enc.key, set);
        }
        set.add(vIdx);
      }
    }
  }

  private recordHoistedRef(key: string, display: string, owner: Scope, token: Token): void {
    const tracker = this.findTracker(owner);
    if (!tracker) return;

    let insideHoisted = false;
    for (const enc of this.enclosingHoisted) {
      if (enc.tracker === tracker) {
        insideHoisted = true;
        if (enc.key !== key) {
          let set = tracker.deps.get(enc.key);
          if (!set) {
            set = new Set();
            tracker.deps.set(enc.key, set);
          }
          set.add(key);
        }
      }
    }

    if (!insideHoisted) {
      tracker.refSites.push({ name: key, display, index: tracker.currentIndex, token });
    }
  }

  private validateInitOrder(tracker: InitTracker): void {
    if (tracker.refSites.length === 0) return;

    // Compute transitive max captured variable index for each hoisted symbol
    const maxCaptured = new Map<string, number>();
    const allKeys = new Set<string>([...tracker.captures.keys(), ...tracker.deps.keys()]);

    for (const key of allKeys) {
      const caps = tracker.captures.get(key);
      let maxIdx = -1;
      if (caps) {
        for (const idx of caps) if (idx > maxIdx) maxIdx = idx;
      }
      maxCaptured.set(key, maxIdx);
    }

    let changed = true;
    while (changed) {
      changed = false;
      for (const [key, depSet] of tracker.deps) {
        let cur = maxCaptured.get(key) ?? -1;
        for (const dep of depSet) {
          const depMax = maxCaptured.get(dep) ?? -1;
          if (depMax > cur) {
            cur = depMax;
            changed = true;
          }
        }
        maxCaptured.set(key, cur);
      }
    }

    for (const ref of tracker.refSites) {
      const reqIdx = maxCaptured.get(ref.name) ?? -1;
      if (reqIdx >= ref.index) {
        const varName = tracker.varNameByIndex.get(reqIdx) ?? "variable";
        this.diagnostics.push(
          new TypeCheckError(
            `Cannot use '${ref.display}' before '${varName}' (captured by '${ref.display}') is initialized.`,
            ref.token
          ).toDiagnostic()
        );
      }
    }
  }

  private checkThisFieldInInit(propToken: Token): FieldInfo {
    const cls = this.currentClass!;
    const prop = propToken.lexeme;

    const ownField = cls.fields.get(prop);
    if (ownField) {
      if (ownField.declOrder >= this.initializingFieldOrder!) {
        throw new TypeCheckError(
          `Field '${prop}' cannot be accessed before it is initialized.`,
          propToken
        );
      }
      return ownField;
    }

    if (cls.parent) {
      const parentField = this.lookupInheritedField(cls.parent, prop);
      if (parentField) return parentField;
      const priv = this.lookupField(cls.parent, prop, true);
      if (priv) throw new TypeCheckError(`Cannot access private field '${prop}' of class '${priv.declaringClass}'.`, propToken);
    }

    if (this.lookupMethods(cls.name, prop).length > 0) {
      throw new TypeCheckError(
        `Cannot call method '${prop}' on 'this' inside a field initializer; move this logic into 'init()'.`,
        propToken
      );
    }

    throw new TypeCheckError(`Class '${cls.name}' has no field '${prop}'.`, propToken);
  }

  private checkMutableTarget(expr: Expr, action: string, token: Token): void {
    switch (expr.kind) {
      case "Grouping":
        this.checkMutableTarget(expr.expr, action, token);
        return;

      case "Identifier": {
        const entry = this.scope.lookup(expr.name);
        if (entry?.isConst) {
          throw new TypeCheckError(
            `Cannot ${action} immutable constant '${expr.name}'.`,
            token
          );
        }
        return;
      }

      case "MemberAccess": {
        const objType = this.exprTypes.get(expr.object);
        if (objType?.kind === "Class") {
          const field = this.lookupField(objType.name, expr.name.lexeme);
          if (field) {
            if (field.isConst) {
              throw new TypeCheckError(
                `Cannot ${action} immutable constant field '${objType.name}.${expr.name.lexeme}'.`,
                token
              );
            }
            return;
          }
        }
        if (this.initializingFieldOrder !== undefined && expr.object.kind === "ThisExpr") {
          const field = this.checkThisFieldInInit(expr.name);
          this.resolvedNames.set(expr, field.runtimeName);
        }
        throw new TypeCheckError(
          `Cannot ${action} temporary value returned by '.${expr.name.lexeme}'; bind it to a 'let' variable first.`,
          token
        );
      }

      case "Index": {
        const objType = this.exprTypes.get(expr.object);
        if (objType?.kind === "Matrix" && expr.indexes.length === 1) {
          throw new TypeCheckError(
            `Cannot ${action} a matrix row slice in place; use 'M[row, col] = ...' or 'M[row] = ...'.`,
            token
          );
        }
        this.checkMutableTarget(expr.object, action, token);
        return;
      }

      default:
        throw new TypeCheckError(
          `Cannot ${action} an immutable temporary value; bind it to a 'let' variable first.`,
          token
        );
    }
  }
}
