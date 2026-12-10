import { Expr, Stmt, TypeNode, AssignTarget, Visibility, Pattern, MatchArm, DestructTarget } from "./ast.js";
import { Token, TokenType } from "./token.js";
import { FuncOverload, Scope, SymbolEntry } from "./scope.js";
import {
  Type, Types, commonType, inoutModesEqual, isAssignable, isThrowsCompatible,
  isInteger, isNumeric, isOrdered, isOrderedNumeric, mangleFuncName, optionalOf,
  paramsEqual, promoteInteger, promoteNumeric, typeEquals, typeToString,
  unwrapOptional, NumericPrimitiveName, isRepresentationSubtype
} from "./types.js";
import { BUILTIN_MODULES, BUILTIN_MODULE_DOCS, BUILTIN_TYPE_DOCS, COLLECTION_CONSTRUCTOR_DOCS, lookupBuiltinMemberInfo } from "./builtins.js";
import { Diagnostic, QEDError, TypeCheckError } from "./diagnostics.js";

export type ModuleLoader = (importPath: string) => {
  readonly stmts: readonly Stmt[];
  readonly diagnostics: readonly Diagnostic[]
} | undefined;

export interface ResolvedOperator {
  readonly ownerName: string;
  readonly mangledName: string;
  readonly negate?: boolean;
}

interface ModuleExports {
  readonly symbols: Map<string, SymbolEntry>;
  readonly structs: Map<string, StructInfo>;
  readonly traits: Map<string, TraitInfo>;
  readonly enums: Map<string, EnumInfo>;
  readonly modules: Map<string, readonly Stmt[]>;
  readonly exprTypes: Map<Expr, Type>;
  readonly resolvedNames: Map<Stmt | Expr, string>;
  readonly resolvedOperators: Map<Expr, ResolvedOperator>;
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
  | "variable" | "const" | "parameter" | "function"
  | "method" | "field" | "property"
  | "struct" | "trait" | "enum" | "type" | "module" | "keyword";

export interface HoverEntry {
  readonly line: number;
  readonly column: number;
  readonly length: number;
  readonly kind: SymbolKind;
  readonly signature: string;
  readonly doc?: string;
}

export type CompletionProbe =
  | { readonly kind: "member"; readonly objType: Type; readonly currentStruct?: string }
  | { readonly kind: "static"; readonly structName: string; readonly currentStruct?: string }
  | { readonly kind: "type"; readonly allowVoid: boolean }
  | { readonly kind: "enumMember"; readonly enumName: string; readonly currentOwner?: string }
  | {
    readonly kind: "identifier";
    readonly symbols: ReadonlyMap<string, SymbolEntry>;
    readonly inStruct: boolean;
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
  readonly isStatic: boolean;
  readonly hasDefault: boolean;
  readonly getVisibility: Visibility;
  readonly setVisibility: Visibility;
  readonly declaringStruct: string;
  readonly token: Token;
  readonly declOrder: number;
  readonly doc?: string;
}

export interface MethodInfo extends FuncOverload {
  readonly visibility: Visibility;
  readonly isStatic: boolean;
  readonly isMutating: boolean;
  readonly declaringStruct: string;
  readonly token: Token;
}

export interface StructInfo {
  readonly name: string;
  readonly traits: Set<string>;
  readonly directTraits: string[];
  readonly doc?: string;
  readonly fields: Map<string, FieldInfo>;
  readonly staticFields: Map<string, FieldInfo>;
  readonly methods: Map<string, MethodInfo[]>;
  readonly staticMethods: Map<string, MethodInfo[]>;
}

export interface TraitInfo {
  readonly name: string;
  readonly parents: string[];
  readonly allParents: Set<string>;
  readonly doc?: string;
  readonly methods: Map<string, MethodInfo[]>;
}

export interface EnumVariantInfo {
  readonly name: string;
  readonly hasFields: boolean;
  readonly fields: Map<string, { readonly type: Type; readonly token: Token }>;
  readonly token: Token;
  readonly doc?: string;
}

export interface EnumInfo {
  readonly name: string;
  readonly traits: Set<string>;
  readonly directTraits: string[];
  readonly doc?: string;
  readonly variants: Map<string, EnumVariantInfo>;
  readonly staticFields: Map<string, FieldInfo>;
  readonly methods: Map<string, MethodInfo[]>;
  readonly staticMethods: Map<string, MethodInfo[]>;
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

function makeBuiltinErrors(): {
  traits: ReadonlyMap<string, TraitInfo>;
  structs: ReadonlyMap<string, StructInfo>;
} {
  const errorTrait: TraitInfo = {
    name: "Error",
    parents: [],
    allParents: new Set(),
    doc: "Base trait for all throwable error values in QED.",
    methods: new Map([
      [
        "message",
        [
          {
            params: [],
            returnType: Types.String,
            hasParens: false,
            mangledName: "message",
            visibility: "public",
            isStatic: false,
            isMutating: false,
            declaringStruct: "Error",
            token: SYNTH_TOKEN,
            doc: "Human-readable description of the error.",
          },
        ],
      ],
    ]),
  };

  const makeErrStruct = (name: string, doc: string): StructInfo => ({
    name,
    traits: new Set(["Error"]),
    directTraits: ["Error"],
    doc,
    fields: new Map([
      [
        "message",
        {
          type: Types.String,
          isConst: true,
          isStatic: false,
          hasDefault: true,
          getVisibility: "public",
          setVisibility: "public",
          declaringStruct: name,
          token: SYNTH_TOKEN,
          declOrder: 0,
          doc: "Human-readable description of the error.",
        },
      ],
    ]),
    staticFields: new Map(),
    methods: new Map([
      [
        "init",
        [
          {
            params: [Types.String],
            returnType: Types.Void,
            hasParens: true,
            mangledName: mangleFuncName("init", [Types.String]),
            visibility: "public",
            isStatic: false,
            isMutating: false,
            declaringStruct: name,
            token: SYNTH_TOKEN,
            doc: "Creates an error with a descriptive message.",
          },
          {
            params: [],
            returnType: Types.Void,
            hasParens: true,
            mangledName: mangleFuncName("init", []),
            visibility: "public",
            isStatic: false,
            isMutating: false,
            declaringStruct: name,
            token: SYNTH_TOKEN,
            doc: "Creates an error with an empty message.",
          },
        ],
      ],
    ]),
    staticMethods: new Map(),
  });

  return {
    traits: new Map([["Error", errorTrait]]),
    structs: new Map([
      ["MathError", makeErrStruct("MathError", "Arithmetic or linear algebra failure.")],
      ["BoundsError", makeErrStruct("BoundsError", "Index out of bounds or missing Map key.")],
      ["ValueError", makeErrStruct("ValueError", "Invalid value or empty Optional unwrap.")],
    ]),
  };
}

const BUILTIN_ERRORS = makeBuiltinErrors();

export class TypeChecker {
  private scope = new Scope();
  private readonly funcParamScopes: Scope[] = [];

  private readonly moduleLoader?: ModuleLoader;
  private readonly moduleCache: Map<string, ModuleExports>;
  private readonly loadingModules: Set<string>;
  private readonly importedPaths = new Set<string>();

  private loopStack: LoopContext[] = [];
  private readonly funcStack: FuncContext[] = [];

  private readonly structs = new Map<string, StructInfo>();
  private readonly traits = new Map<string, TraitInfo>();
  private readonly enums = new Map<string, EnumInfo>();
  private currentStruct?: StructInfo;
  private currentEnum?: EnumInfo;
  private inMutatingMethod = false;
  private inStaticMethod = false;
  private initAssigned?: Set<string>;

  private tryCatchStack: Array<readonly Type[]> = [];
  private inFinallyDepth = 0;

  public readonly exprTypes = new Map<Expr, Type>();
  public readonly loadedModules = new Map<string, readonly Stmt[]>();

  private currentMethodName?: string;
  public readonly resolvedNames = new Map<Stmt | Expr, string>();

  public readonly resolvedOperators = new Map<Expr, ResolvedOperator>();

  private diagnostics: Diagnostic[] = [];

  private readonly collectIntelliSense: boolean;
  private readonly completionProbe?: string;
  public readonly hoverEntries: HoverEntry[] = [];
  public probeResult?: CompletionProbe;

  public readonly coercions = new Map<Expr, NumericPrimitiveName>();
  private readonly initStack: InitTracker[] = [];
  private readonly enclosingHoisted: Array<{ readonly tracker: InitTracker; readonly key: string }> = [];
  private initializingFieldOrder?: number;

  private get currentOwnerName(): string | undefined {
    return this.currentStruct?.name ?? this.currentEnum?.name;
  }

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

  private conformsTo = (sub: string, sup: string): boolean => {
    if (sub === sup) return true;
    const st = this.structs.get(sub);
    if (st) return st.traits.has(sup);
    const tr = this.traits.get(sub);
    if (tr) return tr.allParents.has(sup);
    const en = this.enums.get(sub);
    if (en) return en.traits.has(sup);
    return false;
  };

  private commonTraitAncestor = (a: string, b: string): string | undefined => {
    const traitsOf = (name: string): Set<string> => {
      const st = this.structs.get(name);
      if (st) return new Set(st.traits);
      const tr = this.traits.get(name);
      if (tr) return new Set([name, ...tr.allParents]);
      const en = this.enums.get(name);
      if (en) return new Set(en.traits);
      return new Set();
    };
    const setA = traitsOf(a);
    const setB = traitsOf(b);
    const shared = [...setA].filter((t) => setB.has(t));
    if (shared.length === 0) return undefined;
    const minimal = shared.filter(
      (cand) => !shared.some((other) => other !== cand && this.conformsTo(other, cand))
    );
    if (minimal.length === 1) return minimal[0];
    if (shared.includes("Error")) return "Error";
    return undefined;
  };

  private isErrorType(t: Type): boolean {
    return (
      (t.kind === "Trait" && (t.name === "Error" || this.conformsTo(t.name, "Error"))) ||
      (t.kind === "Struct" && this.conformsTo(t.name, "Error")) ||
      (t.kind === "Enum" && this.conformsTo(t.name, "Error"))
    );
  }

  private isErrorCovered(errType: Type, catchType: Type): boolean {
    if (typeEquals(errType, catchType)) return true;
    return (
      (errType.kind === "Struct" || errType.kind === "Trait" || errType.kind === "Enum") &&
      catchType.kind === "Trait" &&
      this.conformsTo(errType.name, catchType.name)
    );
  }

  private visPrefix(v: Visibility): string {
    return v === "public" ? "" : `${v} `;
  }

  public isMemberAccessible(
    visibility: Visibility,
    declaringStruct: string,
    fromStruct?: string
  ): boolean {
    if (visibility === "public") return true;
    return fromStruct === declaringStruct;
  }

  private assertMemberAccessible(
    visibility: Visibility,
    declaringStruct: string,
    kind: "field" | "method" | "constructor",
    name: string,
    token: Token,
    action: "access" | "modify" = "access"
  ): void {
    if (this.isMemberAccessible(visibility, declaringStruct, this.currentOwnerName)) {
      return;
    }
    const ownerKind = this.enums.has(declaringStruct) ? "enum" : "struct";
    throw new TypeCheckError(
      `Cannot ${action} private ${kind} '${name}' of ${ownerKind} '${declaringStruct}'.`,
      token
    );
  }

  private assertNotCapturedInout(name: string, entry: SymbolEntry, owner: Scope, token: Token): void {
    if (!entry.isInout) return;
    const currentFnScope = this.funcParamScopes[this.funcParamScopes.length - 1];
    if (owner !== currentFnScope) {
      throw new TypeCheckError(
        `Cannot capture 'inout' parameter '${name}' inside a nested function or lambda.`,
        token
      );
    }
  }

  private extractInoutParams(params: readonly { readonly isInout?: boolean }[]): readonly boolean[] | undefined {
    const flags = params.map((p) => Boolean(p.isInout));
    return flags.some(Boolean) ? flags : undefined;
  }

  private checkInoutTarget(target: AssignTarget, token: Token): Type {
    if (target.kind === "Identifier") {
      const found = this.scope.lookupWithOwner(target.name);
      if (!found) {
        throw new TypeCheckError(`Undefined variable '${target.name}'.`, target.token);
      }
      const { entry, owner } = found;
      if (entry.isConst) {
        throw new TypeCheckError(`Cannot pass constant '${target.name}' as 'inout'.`, token);
      }
      this.assertNotCapturedInout(target.name, entry, owner, target.token);
      this.recordVarRead(target.name, owner);
      this.recordHover(
        target.token,
        entry.isInout ? "parameter" : "variable",
        `${entry.isInout ? "inout" : "let"} ${target.name}: ${typeToString(entry.type)}`,
        entry.doc
      );
      return entry.type;
    }

    if (target.kind === "Index") {
      const objType = this.checkExpr(target.object);
      if (objType.kind === "Primitive" && objType.name === "String") {
        throw new TypeCheckError("Cannot pass a String element as 'inout'.", token);
      }
      this.checkMutableTarget(target.object, "pass element as 'inout' of", token);
      return this.checkExpr(target);
    }

    return this.checkAssignTarget(target, token);
  }

  private inoutTargetPath(target: AssignTarget): string[] | undefined {
    const parts: string[] = [];
    let curr: Expr = target;
    while (true) {
      if (curr.kind === "Grouping") { curr = curr.expr; continue; }
      if (curr.kind === "Identifier") { parts.push(`id:${curr.name}`); break; }
      if (curr.kind === "ThisExpr") { parts.push("this"); break; }
      if (curr.kind === "MemberAccess") { parts.push(`.${curr.name.lexeme}`); curr = curr.object; continue; }
      return undefined;
    }
    return parts.reverse();
  }

  private checkInoutAliasing(args: readonly Expr[]): void {
    const paths: Array<{ readonly path: string[]; readonly token: Token }> = [];
    for (const arg of args) {
      if (arg.kind !== "InoutArg") continue;
      const path = this.inoutTargetPath(arg.target);
      if (!path) continue;
      for (const prev of paths) {
        const minLen = Math.min(path.length, prev.path.length);
        let overlap = true;
        for (let i = 0; i < minLen; i++) {
          if (path[i] !== prev.path[i]) { overlap = false; break; }
        }
        if (overlap) {
          throw new TypeCheckError(
            "Overlapping 'inout' arguments in the same call are not allowed.",
            arg.token
          );
        }
      }
      paths.push({ path, token: arg.token });
    }
  }

  private checkAllFieldsInitialized(token: Token, action?: string): void {
    if (!this.initAssigned || !this.currentStruct) return;
    const missing: string[] = [];
    for (const [name, field] of this.currentStruct.fields) {
      if (!field.hasDefault && field.type.kind !== "Optional" && !this.initAssigned.has(name)) {
        missing.push(name);
      }
    }
    if (missing.length > 0) {
      const detail = action
        ? `Cannot ${action} before initializing non-optional field(s): ${missing.join(", ")}.`
        : `Struct '${this.currentStruct.name}' 'init' must initialize non-optional field(s): ${missing.join(", ")}.`;
      throw new TypeCheckError(detail, token);
    }
  }

  private bindDestructTarget(
    target: DestructTarget,
    type: Type,
    isConst: boolean,
    tracker?: InitTracker
  ): void {
    switch (target.kind) {
      case "DestructWildcard":
        return;

      case "DestructIdent": {
        const name = target.name.lexeme;
        if (!this.scope.define(name, { type, isConst })) {
          throw new TypeCheckError(`Variable '${name}' is already declared in this scope.`, target.name);
        }
        if (tracker) {
          tracker.varIndex.set(name, tracker.currentIndex);
          tracker.varNameByIndex.set(tracker.currentIndex, name);
        }
        this.recordHover(
          target.name,
          isConst ? "const" : "variable",
          `${isConst ? "const" : "let"} ${name}: ${typeToString(type)}`
        );
        return;
      }

      case "DestructTuple": {
        if (type.kind !== "Tuple") {
          throw new TypeCheckError(
            `Cannot destructure non-tuple type '${typeToString(type)}'.`,
            target.token
          );
        }
        if (type.elements.length !== target.elements.length) {
          throw new TypeCheckError(
            `Tuple destructuring expects ${target.elements.length} element(s), got ${type.elements.length} in '${typeToString(type)}'.`,
            target.token
          );
        }
        for (let i = 0; i < target.elements.length; i++) {
          this.bindDestructTarget(target.elements[i], type.elements[i], isConst, tracker);
        }
        return;
      }
    }
  }

  constructor(options: TypeCheckerOptions = {}) {
    this.moduleLoader = options.moduleLoader;
    this.moduleCache = options.moduleCache ?? new Map();
    this.loadingModules = options.loadingModules ?? new Set();
    this.collectIntelliSense = options.collectIntelliSense ?? false;
    this.completionProbe = options.completionProbe;
    for (const [name, info] of BUILTIN_ERRORS.traits) this.traits.set(name, info);
    for (const [name, info] of BUILTIN_ERRORS.structs) this.structs.set(name, info);
  }

  public checkProgram(stmts: readonly Stmt[]): Diagnostic[] {
    this.loadedModules.clear();
    this.coercions.clear();
    this.resolvedOperators.clear();
    this.diagnostics = [];
    this.hoverEntries.length = 0;
    this.probeResult = undefined;

    for (const stmt of stmts) {
      if (stmt.kind === "ImportDecl") this.capture(() => this.processImport(stmt));
    }

    // Pass 1: register trait & struct names
    for (const stmt of stmts) {
      if (stmt.kind === "TraitDecl") {
        this.capture(() => {
          const name = stmt.identifier.lexeme;
          if (this.traits.has(name) || this.structs.has(name) || this.enums.has(name)) {
            throw new TypeCheckError(`Type '${name}' is already declared.`, stmt.identifier);
          }
          this.traits.set(name, {
            name,
            parents: [],
            allParents: new Set(),
            doc: stmt.docComment,
            methods: new Map(),
          });
        });
      } else if (stmt.kind === "StructDecl") {
        this.capture(() => {
          const name = stmt.identifier.lexeme;
          if (this.structs.has(name) || this.traits.has(name) || this.enums.has(name)) {
            throw new TypeCheckError(`Type '${name}' is already declared.`, stmt.identifier);
          }
          this.structs.set(name, {
            name,
            traits: new Set(),
            directTraits: [],
            doc: stmt.docComment,
            fields: new Map(),
            staticFields: new Map(),
            methods: new Map(),
            staticMethods: new Map(),
          });
        });
      } else if (stmt.kind === "EnumDecl") {
        this.capture(() => {
          const name = stmt.identifier.lexeme;
          if (this.enums.has(name) || this.structs.has(name) || this.traits.has(name)) {
            throw new TypeCheckError(`Type '${name}' is already declared.`, stmt.identifier);
          }
          this.enums.set(name, {
            name,
            traits: new Set(),
            directTraits: [],
            doc: stmt.docComment,
            variants: new Map(),
            staticFields: new Map(),
            methods: new Map(),
            staticMethods: new Map(),
          });
        })
      }
    }

    // Pass 2: link trait parents with cycle check and struct traits
    for (const stmt of stmts) {
      if (stmt.kind === "TraitDecl") this.capture(() => this.linkTraitParents(stmt));
    }
    for (const stmt of stmts) {
      if (stmt.kind === "TraitDecl") this.capture(() => this.computeTraitAncestors(stmt));
    }
    for (const stmt of stmts) {
      if (stmt.kind === "StructDecl") this.capture(() => this.linkStructTraits(stmt));
    }
    for (const stmt of stmts) {
      if (stmt.kind === "EnumDecl") this.capture(() => this.linkEnumTraits(stmt));
    }

    // Pass 3: hoist signatures
    for (const stmt of stmts) {
      if (stmt.kind === "FuncDecl") this.capture(() => this.hoistFuncSignature(stmt));
      else if (stmt.kind === "TraitDecl") this.capture(() => this.hoistTraitMethods(stmt));
      else if (stmt.kind === "StructDecl") this.capture(() => this.hoistStructMembers(stmt));
      else if (stmt.kind === "EnumDecl") this.capture(() => this.hoistEnumMembers(stmt));
    }

    // Pass 4: check statements & bodies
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

    // Pass 5: validate trait conformance & uninitialized fields without init
    for (const stmt of stmts) {
      if (stmt.kind === "StructDecl") {
        this.capture(() => this.validateStructConformance(stmt.identifier.lexeme));
      } else if (stmt.kind === "EnumDecl") {
        this.capture(() => this.validateEnumConformance(stmt.identifier.lexeme));
      }
    }

    return this.diagnostics;
  }

  private linkTraitParents(stmt: Extract<Stmt, { kind: "TraitDecl" }>): void {
    const tr = this.traits.get(stmt.identifier.lexeme)!;
    for (const parentTok of stmt.parents) {
      const pName = parentTok.lexeme;
      const parent = this.traits.get(pName);
      if (!parent) {
        throw new TypeCheckError(`Parent trait '${pName}' is not defined.`, parentTok);
      }
      tr.parents.push(pName);
      this.recordHover(parentTok, "trait", `trait ${parent.name}`, parent.doc);
    }
  }

  private computeTraitAncestors(stmt: Extract<Stmt, { kind: "TraitDecl" }>): void {
    const tr = this.traits.get(stmt.identifier.lexeme)!;
    const visit = (curr: string, stack: Set<string>): void => {
      const info = this.traits.get(curr);
      if (!info) return;
      for (const p of info.parents) {
        if (p === tr.name || stack.has(p)) {
          throw new TypeCheckError(
            `Circular trait inheritance detected involving '${tr.name}'.`,
            stmt.identifier
          );
        }
        tr.allParents.add(p);
        stack.add(p);
        visit(p, stack);
        stack.delete(p);
      }
    };
    visit(tr.name, new Set([tr.name]));
  }

  private linkStructTraits(stmt: Extract<Stmt, { kind: "StructDecl" }>): void {
    const st = this.structs.get(stmt.identifier.lexeme)!;
    for (const tok of stmt.traits) {
      const tName = tok.lexeme;
      const tr = this.traits.get(tName);
      if (!tr) {
        throw new TypeCheckError(
          `'${tName}' is not a trait (structs can only conform to traits).`,
          tok
        );
      }
      st.directTraits.push(tName);
      st.traits.add(tName);
      for (const anc of tr.allParents) st.traits.add(anc);
      this.recordHover(tok, "trait", `trait ${tr.name}`, tr.doc);
    }
  }

  private linkEnumTraits(stmt: Extract<Stmt, { kind: "EnumDecl" }>): void {
    const en = this.enums.get(stmt.identifier.lexeme)!;
    for (const tok of stmt.traits) {
      const tName = tok.lexeme;
      const tr = this.traits.get(tName);
      if (!tr) {
        throw new TypeCheckError(
          `'${tName}' is not a trait (enums can only conform to traits).`,
          tok
        );
      }
      en.directTraits.push(tName);
      en.traits.add(tName);
      for (const anc of tr.allParents) en.traits.add(anc);
      this.recordHover(tok, "trait", `trait ${tr.name}`, tr.doc);
    }
  }

  private hoistTraitMethods(stmt: Extract<Stmt, { kind: "TraitDecl" }>): void {
    const tr = this.traits.get(stmt.identifier.lexeme)!;
    for (const sig of stmt.methods) {
      const name = sig.identifier.lexeme;
      if (name === "init") {
        throw new TypeCheckError("Traits cannot declare 'init' constructors.", sig.identifier);
      }
      const params = sig.params.map((p) => {
        if (!p.typeAnnotation) {
          throw new TypeCheckError(`Parameter '${p.name.lexeme}' in trait '${tr.name}.${name}' requires a type annotation.`, p.name);
        }
        return this.resolveTypeNode(p.typeAnnotation);
      });
      const returnType = sig.returnType ? this.resolveTypeNode(sig.returnType, true) : Types.Void;
      const throwsType = sig.throwsType ? this.resolveErrorType(sig.throwsType) : undefined;
      const inoutParams = this.extractInoutParams(sig.params);
      const mangledName = sig.hasParens ? mangleFuncName(name, params, inoutParams) : name;

      const list = tr.methods.get(name) ?? [];
      if (list.length > 0) {
        if (!sig.hasParens || list.some((m) => !m.hasParens)) {
          throw new TypeCheckError(`Cannot overload parameterless method '${name}' in trait '${tr.name}'.`, sig.identifier);
        }
        if (list.some((m) => paramsEqual(m.params, params, m.inoutParams, inoutParams))) {
          throw new TypeCheckError(`Duplicate signature for '${tr.name}.${name}'.`, sig.identifier);
        }
      }
      list.push({
        params,
        ...(inoutParams ? { inoutParams } : {}),
        returnType,
        throwsType,
        hasParens: sig.hasParens,
        mangledName,
        visibility: "public",
        isStatic: false,
        isMutating: sig.isMutating,
        declaringStruct: tr.name,
        token: sig.identifier,
        doc: sig.docComment,
      });
      tr.methods.set(name, list);
    }
  }

  private hoistStructMembers(stmt: Extract<Stmt, { kind: "StructDecl" }>): void {
    const st = this.structs.get(stmt.identifier.lexeme)!;

    for (let idx = 0; idx < stmt.members.length; idx++) {
      const member = stmt.members[idx];
      if (member.kind === "VarDecl" && member.typeAnnotation) {
        const fieldName = member.name.lexeme;
        const targetFields = member.isStatic ? st.staticFields : st.fields;
        const targetMethods = member.isStatic ? st.staticMethods : st.methods;
        if (targetFields.has(fieldName) || targetMethods.has(fieldName)) {
          throw new TypeCheckError(`Duplicate member '${fieldName}' in struct '${st.name}'.`, member.name);
        }
        const getVis: Visibility = member.visibility ?? "public";
        const setVis: Visibility = member.setVisibility ?? getVis;
        targetFields.set(fieldName, {
          type: this.resolveTypeNode(member.typeAnnotation),
          isConst: member.isConst,
          isStatic: Boolean(member.isStatic),
          hasDefault: member.initializer !== undefined,
          getVisibility: getVis,
          setVisibility: setVis,
          declaringStruct: st.name,
          token: member.name,
          doc: member.docComment,
          declOrder: idx,
        });
      } else if (member.kind === "FuncDecl") {
        const methodName = member.identifier.lexeme;
        const methodKey = member.isOperator ? `op$${methodName}` : methodName;
        const isStatic = Boolean(member.isStatic);
        const isMutating = Boolean(member.isMutating);
        if (methodName === "init" && (isStatic || isMutating)) {
          throw new TypeCheckError("'init' cannot be marked 'static' or 'mutating'.", member.identifier);
        }
        const targetFields = isStatic ? st.staticFields : st.fields;
        const targetMethods = isStatic ? st.staticMethods : st.methods;
        if (targetFields.has(methodName)) {
          throw new TypeCheckError(`Duplicate member '${methodName}' in struct '${st.name}'.`, member.identifier);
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
        const inoutParams = this.extractInoutParams(member.params);
        if (member.isOperator) {
          this.validateOperatorDecl(st.name, member.identifier, params, inoutParams);
        }
        const mangledName = hasParens ? mangleFuncName(methodKey, params, inoutParams) : methodKey;
        this.resolvedNames.set(member, mangledName);
        const list = targetMethods.get(methodKey) ?? [];

        if (list.length > 0) {
          if (!hasParens || list.some((m) => !m.hasParens)) {
            throw new TypeCheckError(
              `Cannot overload parameterless method '${methodName}' in struct '${st.name}'.`,
              member.identifier
            );
          }
          if (list.some((m) => paramsEqual(m.params, params, m.inoutParams, inoutParams))) {
            throw new TypeCheckError(
              `Duplicate overload for method '${st.name}.${methodName}(${params.map(typeToString).join(", ")})'.`,
              member.identifier
            );
          }
        }
        list.push({
          params,
          ...(inoutParams ? { inoutParams } : {}),
          returnType,
          throwsType,
          hasParens,
          mangledName,
          visibility,
          isStatic,
          isMutating,
          declaringStruct: st.name,
          token: member.identifier,
          doc: member.docComment,
        });
        targetMethods.set(methodKey, list);
      }
    }
  }

  private hoistEnumMembers(stmt: Extract<Stmt, { kind: "EnumDecl" }>): void {
    const en = this.enums.get(stmt.identifier.lexeme)!;

    for (const v of stmt.variants) {
      const vName = v.name.lexeme;
      if (en.variants.has(vName)) {
        throw new TypeCheckError(`Duplicate variant '${vName}' in enum '${en.name}'.`, v.name);
      }
      const fields = new Map<string, { readonly type: Type; readonly token: Token }>();
      for (const f of v.fields) {
        const fName = f.name.lexeme;
        if (fields.has(fName)) {
          throw new TypeCheckError(`Duplicate field '${fName}' in variant '${en.name}.${vName}'.`, f.name);
        }
        fields.set(fName, { type: this.resolveTypeNode(f.typeAnnotation), token: f.name });
      }
      en.variants.set(vName, { name: vName, hasFields: v.hasFields, fields, token: v.name, doc: v.docComment });
    }

    for (let idx = 0; idx < stmt.members.length; idx++) {
      const member = stmt.members[idx];
      if (member.kind === "VarDecl" && member.typeAnnotation) {
        const fieldName = member.name.lexeme;
        if (en.variants.has(fieldName) || en.staticFields.has(fieldName) || en.staticMethods.has(fieldName)) {
          throw new TypeCheckError(`Duplicate static member '${fieldName}' in enum '${en.name}'.`, member.name);
        }
        const getVis: Visibility = member.visibility ?? "public";
        const setVis: Visibility = member.setVisibility ?? getVis;
        en.staticFields.set(fieldName, {
          type: this.resolveTypeNode(member.typeAnnotation),
          isConst: member.isConst,
          isStatic: true,
          hasDefault: member.initializer !== undefined,
          getVisibility: getVis,
          setVisibility: setVis,
          declaringStruct: en.name,
          token: member.name,
          doc: member.docComment,
          declOrder: idx,
        });
      } else if (member.kind === "FuncDecl") {
        const methodName = member.identifier.lexeme;
        const methodKey = member.isOperator ? `op$${methodName}` : methodName;
        const isStatic = Boolean(member.isStatic);
        if (isStatic && (en.variants.has(methodName) || en.staticFields.has(methodName))) {
          throw new TypeCheckError(`Duplicate static member '${methodName}' in enum '${en.name}'.`, member.identifier);
        }
        const params = this.resolveFuncParams(member);
        const hasParens = member.hasParens ?? true;
        const returnType = member.returnType ? this.resolveTypeNode(member.returnType, true) : undefined;
        const throwsType = member.throwsType ? this.resolveErrorType(member.throwsType) : undefined;
        const visibility: Visibility = member.visibility ?? "public";
        const inoutParams = this.extractInoutParams(member.params);
        if (member.isOperator) {
          this.validateOperatorDecl(en.name, member.identifier, params, inoutParams);
        }
        const mangledName = hasParens ? mangleFuncName(methodKey, params, inoutParams) : methodKey;
        this.resolvedNames.set(member, mangledName);

        const targetMethods = isStatic ? en.staticMethods : en.methods;
        const list = targetMethods.get(methodKey) ?? [];
        if (list.length > 0) {
          if (!hasParens || list.some((m) => !m.hasParens)) {
            throw new TypeCheckError(
              `Cannot overload parameterless method '${methodName}' in enum '${en.name}'.`,
              member.identifier
            );
          }
          if (list.some((m) => paramsEqual(m.params, params, m.inoutParams, inoutParams))) {
            throw new TypeCheckError(
              `Duplicate overload for method '${en.name}.${methodName}(${params.map(typeToString).join(", ")})'.`,
              member.identifier
            );
          }
        }
        list.push({
          params,
          ...(inoutParams ? { inoutParams } : {}),
          returnType,
          throwsType,
          hasParens,
          mangledName,
          visibility,
          isStatic,
          isMutating: false,
          declaringStruct: en.name,
          token: member.identifier,
          doc: member.docComment,
        });
        targetMethods.set(methodKey, list);
      }
    }
  }

  private validateStructConformance(structName: string): void {
    const st = this.structs.get(structName);
    if (!st) return;

    // Uninitialized non-optional fields require an explicit init
    const hasInit = (st.methods.get("init")?.length ?? 0) > 0;
    if (!hasInit) {
      for (const [fieldName, field] of st.fields) {
        if (!field.hasDefault && field.type.kind !== "Optional") {
          this.diagnostics.push(
            new TypeCheckError(
              `Struct '${st.name}' has uninitialized non-optional field '${fieldName}' and declares no 'init' constructor.`,
              field.token
            ).toDiagnostic()
          );
        }
      }
    }

    // Check every required method of every conformed trait
    for (const traitName of st.traits) {
      const tr = this.traits.get(traitName);
      if (!tr) continue;
      for (const [methodName, reqs] of tr.methods) {
        for (const req of reqs) {
          // A readable public field satisfies a parameterless non-mutating trait requirement
          const field = st.fields.get(methodName);
          if (!req.hasParens && !req.isMutating && field) {
            if (field.getVisibility !== "public") {
              this.diagnostics.push(
                new TypeCheckError(
                  `Field '${st.name}.${methodName}' must be 'public' to satisfy trait '${traitName}'.`,
                  field.token
                ).toDiagnostic()
              );
            } else if (req.returnType && !isRepresentationSubtype(field.type, req.returnType, this.conformsTo)) {
              this.diagnostics.push(
                new TypeCheckError(
                  `Field '${st.name}.${methodName}' of type '${typeToString(field.type)}' does not satisfy '${traitName}.${methodName}: ${typeToString(req.returnType)}'.`,
                  field.token
                ).toDiagnostic()
              );
            }
            continue;
          }

          const impls = st.methods.get(methodName) ?? [];
          const match = impls.find(
            (m) => m.hasParens === req.hasParens && paramsEqual(m.params, req.params, m.inoutParams, req.inoutParams)
          );
          if (!match) {
            const sig = this.formatOverloadSig(`${traitName}.${methodName}`, req, "");
            this.diagnostics.push(
              new TypeCheckError(
                `Struct '${st.name}' does not implement required trait method '${sig}'.`,
                req.token
              ).toDiagnostic()
            );
            continue;
          }
          if (match.visibility !== "public") {
            this.diagnostics.push(
              new TypeCheckError(
                `Method '${st.name}.${methodName}' must be 'public' to satisfy trait '${traitName}'.`,
                match.token
              ).toDiagnostic()
            );
          }
          if (match.isMutating && !req.isMutating) {
            this.diagnostics.push(
              new TypeCheckError(
                `Mutating method '${st.name}.${methodName}' cannot satisfy non-mutating requirement '${traitName}.${methodName}'.`,
                match.token
              ).toDiagnostic()
            );
          }
          if (match.returnType && req.returnType && !isRepresentationSubtype(match.returnType, req.returnType, this.conformsTo)) {
            this.diagnostics.push(
              new TypeCheckError(
                `Method '${st.name}.${methodName}' returns '${typeToString(match.returnType)}', incompatible with '${traitName}.${methodName}' returning '${typeToString(req.returnType)}'.`,
                match.token
              ).toDiagnostic()
            );
          }
          if (!isThrowsCompatible(match.throwsType, req.throwsType, this.conformsTo)) {
            this.diagnostics.push(
              new TypeCheckError(
                `Method '${st.name}.${methodName}' has incompatible 'throws' clause for trait '${traitName}'.`,
                match.token
              ).toDiagnostic()
            );
          }
        }
      }
    }
  }

  private validateEnumConformance(enumName: string): void {
    const en = this.enums.get(enumName);
    if (!en) return;
    for (const traitName of en.traits) {
      const tr = this.traits.get(traitName);
      if (!tr) continue;
      for (const [methodName, reqs] of tr.methods) {
        for (const req of reqs) {
          const impls = en.methods.get(methodName) ?? [];
          const match = impls.find(
            (m) => m.hasParens === req.hasParens && paramsEqual(m.params, req.params, m.inoutParams, req.inoutParams)
          );
          if (!match) {
            const sig = this.formatOverloadSig(`${traitName}.${methodName}`, req, "");
            this.diagnostics.push(
              new TypeCheckError(
                `Enum '${en.name}' does not implement required trait method '${sig}'.`,
                req.token
              ).toDiagnostic()
            );
            continue;
          }
          if (match.visibility !== "public") {
            this.diagnostics.push(
              new TypeCheckError(
                `Method '${en.name}.${methodName}' must be 'public' to satisfy trait '${traitName}'.`,
                match.token
              ).toDiagnostic()
            );
          }
          if (match.returnType && req.returnType && !isRepresentationSubtype(match.returnType, req.returnType, this.conformsTo)) {
            this.diagnostics.push(
              new TypeCheckError(
                `Method '${en.name}.${methodName}' returns '${typeToString(match.returnType)}', incompatible with '${traitName}.${methodName}' returning '${typeToString(req.returnType)}'.`,
                match.token
              ).toDiagnostic()
            );
          }
          if (!isThrowsCompatible(match.throwsType, req.throwsType, this.conformsTo)) {
            this.diagnostics.push(
              new TypeCheckError(
                `Method '${en.name}.${methodName}' has incompatible 'throws' clause for trait '${traitName}'.`,
                match.token
              ).toDiagnostic()
            );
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
          traits: new Map(child.traits),
          structs: new Map(child.structs),
          enums: new Map(child.enums),
          modules: modMap,
          exprTypes: new Map(child.exprTypes),
          resolvedNames: new Map(child.resolvedNames),
          resolvedOperators: new Map(child.resolvedOperators),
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
    for (const [expr, op] of exports.resolvedOperators)
      this.resolvedOperators.set(expr, op);
    for (const [expr, tag] of exports.coercions) {
      this.coercions.set(expr, tag);
    }

    for (const [name, clsInfo] of exports.traits) {
      const existing = this.traits.get(name);
      if (existing && existing !== clsInfo) {
        throw new TypeCheckError(
          `Import '${importPath}' conflicts with existing trait '${name}'.`,
          stmt.path
        );
      }
      this.traits.set(name, clsInfo);
    }

    for (const [name, clsInfo] of exports.structs) {
      const existing = this.structs.get(name);
      if (existing && existing !== clsInfo) {
        throw new TypeCheckError(
          `Import '${importPath}' conflicts with existing struct '${name}'.`,
          stmt.path
        );
      }
      this.structs.set(name, clsInfo);
    }

    for (const [name, enInfo] of exports.enums) {
      const existing = this.enums.get(name);
      if (existing && existing !== enInfo) {
        throw new TypeCheckError(
          `Import '${importPath}' conflicts with existing enum '${name}'.`,
          stmt.path
        );
      }
      this.enums.set(name, enInfo);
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
          if (existing.overloads.some((e) => paramsEqual(e.params, ov.params, e.inoutParams, ov.inoutParams))) {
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

  private lookupOperatorOverload(
    opLexeme: string,
    argTypes: readonly Type[],
    argExprs: readonly (Expr | undefined)[],
    opToken: Token
  ): MethodInfo | undefined {
    const owners = new Set<string>();
    for (const t of argTypes) {
      if (t.kind === "Struct" || t.kind === "Enum") owners.add(t.name);
    }
    if (owners.size === 0) return undefined;

    const opKey = `op$${opLexeme}`;
    const candidates: MethodInfo[] = [];
    for (const ownerName of owners) {
      const owner = this.structs.get(ownerName) ?? this.enums.get(ownerName);
      const list = owner?.staticMethods.get(opKey);
      if (!list) continue;
      for (const m of list) {
        if (m.params.length === argTypes.length) candidates.push(m);
      }
    }
    if (candidates.length === 0) return undefined;

    const viable = candidates.filter((c) =>
      argTypes.every((argT, i) => isAssignable(argT, c.params[i], this.conformsTo))
    );
    if (viable.length === 0) return undefined;

    let chosen: MethodInfo | undefined;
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
      throw new TypeCheckError(
        `Ambiguous overload for operator '${opLexeme}' with operand type(s) (${got}).`,
        opToken
      );
    }

    this.assertMemberAccessible(chosen.visibility, chosen.declaringStruct, "method", opLexeme, opToken);
    if (chosen.returnType === undefined) {
      throw new TypeCheckError(
        `Operator '${opLexeme}' on '${chosen.declaringStruct}' is referenced before its return type is inferred; add an explicit return type.`,
        opToken
      );
    }
    if (chosen.throwsType) this.recordThrownError(chosen.throwsType, opToken);
    for (let i = 0; i < argExprs.length; i++) {
      if (argExprs[i]) this.recordCoercion(argExprs[i]!, argTypes[i], chosen.params[i]);
    }
    this.recordHover(
      opToken,
      "method",
      this.formatOverloadSig(`${chosen.declaringStruct}.${opLexeme}`, chosen, "static func "),
      chosen.doc
    );
    return chosen;
  }

  private resolveBinaryOperator(
    expr: Expr,
    op: Token,
    left: Type,
    right: Type,
    leftExpr?: Expr,
    rightExpr?: Expr
  ): Type | undefined {
    const direct = this.lookupOperatorOverload(op.lexeme, [left, right], [leftExpr, rightExpr], op);
    if (direct) {
      this.resolvedOperators.set(expr, {
        ownerName: direct.declaringStruct,
        mangledName: direct.mangledName,
      });
      return direct.returnType!;
    }

    if (op.type === TokenType.BANG_EQUAL) {
      const eqOp = this.lookupOperatorOverload("==", [left, right], [leftExpr, rightExpr], op);
      if (eqOp) {
        this.resolvedOperators.set(expr, {
          ownerName: eqOp.declaringStruct,
          mangledName: eqOp.mangledName,
          negate: true,
        });
        return Types.Boolean;
      }
    }

    return undefined;
  }

  private resolveUnaryOperator(
    expr: Expr,
    op: Token,
    operand: Type,
    operandExpr: Expr
  ): Type | undefined {
    const lexeme = op.type === TokenType.NOT ? "!" : op.lexeme;
    const found = this.lookupOperatorOverload(lexeme, [operand], [operandExpr], op);
    if (!found) return undefined;
    this.resolvedOperators.set(expr, {
      ownerName: found.declaringStruct,
      mangledName: found.mangledName,
    });
    return found.returnType!;
  }

  private resolveApproxEqualOperator(
    expr: Expr,
    op: Token,
    left: Type,
    right: Type,
    tol: Type,
    leftExpr: Expr,
    rightExpr: Expr,
    tolExpr: Expr
  ): Type | undefined {
    const found = this.lookupOperatorOverload(
      "~=",
      [left, right, tol],
      [leftExpr, rightExpr, tolExpr],
      op
    );
    if (!found) return undefined;
    this.resolvedOperators.set(expr, {
      ownerName: found.declaringStruct,
      mangledName: found.mangledName,
    });
    return found.returnType!;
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
        `Error type must be 'Error' or a type conforming of 'Error', got '${typeToString(t)}'.`,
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
    const inoutParams = this.extractInoutParams(stmt.params);
    const mangledName = mangleFuncName(name, params, inoutParams);
    this.resolvedNames.set(stmt, mangledName);

    const overload: FuncOverload = {
      params,
      ...(inoutParams ? { inoutParams } : {}),
      returnType,
      throwsType,
      hasParens,
      mangledName,
      doc: stmt.docComment,
    };
    const existing = this.scope.lookupOwn(name);

    if (!existing) {
      const fnType: Type = {
        kind: "Function",
        params,
        ...(inoutParams ? { inoutParams } : {}),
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
    if (existing.overloads.some((o) => paramsEqual(o.params, params, o.inoutParams, inoutParams))) {
      throw new TypeCheckError(
        `Duplicate overload for function '${name}(${params.map(typeToString).join(", ")})'.`,
        stmt.identifier
      );
    }
    existing.overloads.push(overload);
  }

  private checkStmt(stmt: Stmt): void {
    switch (stmt.kind) {
      case "VarDecl": {
        const expected = stmt.typeAnnotation
          ? this.resolveTypeNode(stmt.typeAnnotation)
          : undefined;

        const initExpr = stmt.initializer!;
        const initType = this.checkExpr(initExpr, expected);

        if (expected && !isAssignable(initType, expected, this.conformsTo)) {
          throw new TypeCheckError(
            `Cannot assign '${typeToString(initType)}' to '${stmt.name.lexeme}' of type '${typeToString(expected)}'.`,
            stmt.name
          );
        }
        if (expected) this.recordCoercion(initExpr, initType, expected);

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

      case "DestructDecl": {
        const expected = stmt.typeAnnotation
          ? this.resolveTypeNode(stmt.typeAnnotation)
          : undefined;
        const initType = this.checkExpr(stmt.initializer, expected);
        if (expected && !isAssignable(initType, expected, this.conformsTo)) {
          throw new TypeCheckError(
            `Cannot assign '${typeToString(initType)}' to destructured type '${typeToString(expected)}'.`,
            stmt.token
          );
        }
        const finalType = expected ?? initType;
        const activeTracker = this.findTracker(this.scope);
        this.bindDestructTarget(stmt.target, finalType, stmt.isConst, activeTracker);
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
        if (loop.expectedValue && !isAssignable(valType, loop.expectedValue, this.conformsTo)) {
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
          if (!isAssignable(retType, fn.declaredReturn, this.conformsTo)) {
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

        if (this.initAssigned)
          this.checkAllFieldsInitialized(stmt.token);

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

      case "TraitDecl": {
        if (this.scope.parent !== undefined) {
          throw new TypeCheckError("'trait' declarations are only allowed at the top level.", stmt.identifier);
        }
        const tr = this.traits.get(stmt.identifier.lexeme)!;
        const pStr = tr.parents.length > 0 ? ` : ${tr.parents.join(", ")}` : "";
        this.recordHover(stmt.identifier, "trait", `trait ${tr.name}${pStr}`, tr.doc);
        return;
      }

      case "StructDecl": {
        if (this.scope.parent !== undefined) {
          throw new TypeCheckError("'struct' declarations are only allowed at the top level.", stmt.identifier);
        }
        const st = this.structs.get(stmt.identifier.lexeme)!;
        const prevStruct = this.currentStruct;
        this.currentStruct = st;
        const tStr = st.directTraits.length > 0 ? ` : ${st.directTraits.join(", ")}` : "";
        this.recordHover(stmt.identifier, "struct", `struct ${st.name}${tStr}`, st.doc);

        const topTracker = this.findTracker(this.scope);
        if (topTracker) {
          this.enclosingHoisted.push({ tracker: topTracker, key: `struct:${st.name}` });
        }
        try {
          for (let idx = 0; idx < stmt.members.length; idx++) {
            const member = stmt.members[idx];
            if (member.kind !== "VarDecl") continue;
            this.capture(() => {
              const targetFields = member.isStatic ? st.staticFields : st.fields;
              const targetMethods = member.isStatic ? st.staticMethods : st.methods;
              const prevFieldOrder = this.initializingFieldOrder;
              const prevStatic = this.inStaticMethod;
              this.initializingFieldOrder = member.isStatic ? undefined : idx;
              this.inStaticMethod = Boolean(member.isStatic);
              try {
                if (member.typeAnnotation) {
                  const field = targetFields.get(member.name.lexeme);
                  if (!field) return;
                  if (member.initializer) {
                    const initType = this.checkExpr(member.initializer, field.type);
                    if (!isAssignable(initType, field.type, this.conformsTo)) {
                      throw new TypeCheckError(
                        `Cannot assign '${typeToString(initType)}' to field '${member.name.lexeme}' of type '${typeToString(field.type)}'.`,
                        member.name
                      );
                    }
                    this.recordCoercion(member.initializer, initType, field.type);
                  }
                  const staticStr = field.isStatic ? "static " : "";
                  this.recordHover(
                    member.name,
                    "field",
                    `${this.visPrefix(field.getVisibility)}${staticStr}${field.isConst ? "const" : "let"} ${st.name}.${member.name.lexeme}: ${typeToString(field.type)}`,
                    field.doc
                  );
                } else {
                  const fieldName = member.name.lexeme;
                  if (targetFields.has(fieldName) || targetMethods.has(fieldName)) {
                    throw new TypeCheckError(`Duplicate member '${fieldName}' in struct '${st.name}'.`, member.name);
                  }
                  const initType = this.checkExpr(member.initializer!);
                  if (initType.kind === "Primitive" && initType.name === "None") {
                    throw new TypeCheckError(
                      `Cannot infer type of field '${fieldName}' from 'None'; add an explicit type annotation.`,
                      member.name
                    );
                  }
                  const getVis: Visibility = member.visibility ?? "public";
                  const setVis: Visibility = member.setVisibility ?? getVis;
                  targetFields.set(fieldName, {
                    type: initType,
                    isConst: member.isConst,
                    isStatic: Boolean(member.isStatic),
                    hasDefault: true,
                    getVisibility: getVis,
                    setVisibility: setVis,
                    declaringStruct: st.name,
                    token: member.name,
                    declOrder: idx,
                    doc: member.docComment,
                  });
                  const staticStr = member.isStatic ? "static " : "";
                  this.recordHover(
                    member.name,
                    "field",
                    `${this.visPrefix(getVis)}${staticStr}${member.isConst ? "const" : "let"} ${st.name}.${fieldName}: ${typeToString(initType)}`,
                    member.docComment
                  );
                }
              } finally {
                this.initializingFieldOrder = prevFieldOrder;
                this.inStaticMethod = prevStatic;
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
          this.currentStruct = prevStruct;
        }
        return;
      }

      case "EnumDecl": {
        if (this.scope.parent !== undefined) {
          throw new TypeCheckError("'enum' declarations are only allowed at the top level.", stmt.identifier);
        }
        const en = this.enums.get(stmt.identifier.lexeme)!;
        const prevEnum = this.currentEnum;
        this.currentEnum = en;
        const tStr = en.directTraits.length > 0 ? ` : ${en.directTraits.join(", ")}` : "";
        this.recordHover(stmt.identifier, "enum", `enum ${en.name}${tStr}`, en.doc);

        const topTracker = this.findTracker(this.scope);
        if (topTracker) {
          this.enclosingHoisted.push({ tracker: topTracker, key: `enum:${en.name}` });
        }
        try {
          for (let idx = 0; idx < stmt.members.length; idx++) {
            const member = stmt.members[idx];
            if (member.kind !== "VarDecl") continue;
            this.capture(() => {
              const prevStatic = this.inStaticMethod;
              this.inStaticMethod = true;
              try {
                if (member.typeAnnotation) {
                  const field = en.staticFields.get(member.name.lexeme);
                  if (!field || !member.initializer) return;
                  const initType = this.checkExpr(member.initializer, field.type);
                  if (!isAssignable(initType, field.type, this.conformsTo)) {
                    throw new TypeCheckError(
                      `Cannot assign '${typeToString(initType)}' to static field '${member.name.lexeme}' of type '${typeToString(field.type)}'.`,
                      member.name
                    );
                  }
                  this.recordCoercion(member.initializer, initType, field.type);
                  this.recordHover(
                    member.name,
                    "field",
                    `${this.visPrefix(field.getVisibility)}static ${field.isConst ? "const" : "let"} ${en.name}.${member.name.lexeme}: ${typeToString(field.type)}`,
                    field.doc
                  );
                } else {
                  const fieldName = member.name.lexeme;
                  if (en.variants.has(fieldName) || en.staticFields.has(fieldName) || en.staticMethods.has(fieldName)) {
                    throw new TypeCheckError(`Duplicate static member '${fieldName}' in enum '${en.name}'.`, member.name);
                  }
                  const initType = this.checkExpr(member.initializer!);
                  if (initType.kind === "Primitive" && initType.name === "None") {
                    throw new TypeCheckError(
                      `Cannot infer type of field '${fieldName}' from 'None'; add an explicit type annotation.`,
                      member.name
                    );
                  }
                  const getVis: Visibility = member.visibility ?? "public";
                  const setVis: Visibility = member.setVisibility ?? getVis;
                  en.staticFields.set(fieldName, {
                    type: initType,
                    isConst: member.isConst,
                    isStatic: true,
                    hasDefault: true,
                    getVisibility: getVis,
                    setVisibility: setVis,
                    declaringStruct: en.name,
                    token: member.name,
                    declOrder: idx,
                    doc: member.docComment,
                  });
                  this.recordHover(
                    member.name,
                    "field",
                    `${this.visPrefix(getVis)}static ${member.isConst ? "const" : "let"} ${en.name}.${fieldName}: ${typeToString(initType)}`,
                    member.docComment
                  );
                }
              } finally {
                this.inStaticMethod = prevStatic;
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
          this.currentEnum = prevEnum;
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
    const inoutParams = this.extractInoutParams(stmt.params);
    const methodKey = stmt.isOperator ? `op$${name}` : name;
    const mangledName =
      isMethod && !stmt.hasParens ? methodKey : mangleFuncName(methodKey, paramTypes, inoutParams);
    this.resolvedNames.set(stmt, mangledName);

    const prevMutating = this.inMutatingMethod;
    const prevStatic = this.inStaticMethod;
    const prevInitAssigned = this.initAssigned;
    this.inMutatingMethod = isMethod && Boolean(stmt.isMutating);
    this.inStaticMethod = isMethod && Boolean(stmt.isStatic);

    if (isMethod && name === "init" && this.currentStruct) {
      this.initAssigned = new Set<string>();
      for (const [fName, f] of this.currentStruct.fields) {
        if (f.hasDefault) this.initAssigned.add(fName);
      }
    } else {
      this.initAssigned = undefined;
    }

    const recordDeclHover = (retType: Type): void => {
      const paramsStr = (stmt.hasParens ?? true)
        ? `(${paramTypes
          .map((t, i) => (inoutParams?.[i] ? `inout ${typeToString(t)}` : typeToString(t)))
          .join(", ")})`
        : "";
      const owner = isMethod && this.currentOwnerName ? `${this.currentOwnerName}.` : "";
      const mod = isMethod
        ? `${this.visPrefix(visibility)}${stmt.isStatic ? "static " : ""}${stmt.isMutating ? "mutating " : ""}`
        : "";
      const throwStr = declaredThrows ? ` throws ${typeToString(declaredThrows)}` : "";
      this.recordHover(
        stmt.identifier,
        isMethod ? "method" : "function",
        `${mod}func ${owner}${name}${paramsStr}: ${typeToString(retType)}${throwStr}`,
        stmt.docComment
      );
    };

    if (declaredReturn) {
      recordDeclHover(declaredReturn);
    }

    const prevScope = this.scope;
    const prevMethodName = this.currentMethodName;
    this.scope = new Scope(prevScope);
    this.funcParamScopes.push(this.scope);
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
        const isInout = Boolean(param.isInout);
        if (
          !this.scope.define(param.name.lexeme, {
            type: paramTypes[i],
            isConst: !isInout,
            ...(isInout ? { isInout: true } : {}),
          })
        ) {
          throw new TypeCheckError(`Duplicate parameter '${param.name.lexeme}'.`, param.name);
        }
        this.recordHover(
          param.name,
          "parameter",
          `${isInout ? "inout " : ""}${param.name.lexeme}: ${typeToString(paramTypes[i])}`
        );
      });

      bodyType = this.checkExpr(stmt.body, declaredReturn);
      if (this.initAssigned && !(bodyType.kind === "Primitive" && bodyType.name === "Never")) {
        this.checkAllFieldsInitialized(stmt.identifier);
      }
    } finally {
      this.funcStack.pop();
      if (ownerTracker) this.enclosingHoisted.pop();
      this.scope = prevScope;
      this.funcParamScopes.pop();
      this.loopStack = prevLoops;
      this.currentMethodName = prevMethodName;
      this.tryCatchStack = prevTryStack;
      this.inFinallyDepth = prevFinallyDepth;
      this.inMutatingMethod = prevMutating;
      this.inStaticMethod = prevStatic;
      this.initAssigned = prevInitAssigned;
    }

    if (fnCtx.unhandledThrows.length > 0) {
      let combinedName: string | undefined =
        declaredThrows && (declaredThrows.kind === "Struct" || declaredThrows.kind === "Trait" || declaredThrows.kind === "Enum")
          ? declaredThrows.name
          : undefined;
      for (const u of fnCtx.unhandledThrows) {
        if (u.type.kind === "Struct" || u.type.kind === "Trait" || u.type.kind === "Enum") {
          combinedName = combinedName
            ? this.commonTraitAncestor(combinedName, u.type.name)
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

    const checkOpReturn = (ret: Type): void => {
      if (
        stmt.isOperator &&
        (name === "==" || name === "!=" || name === "~=") &&
        !(ret.kind === "Primitive" && ret.name === "Boolean")
      ) {
        throw new TypeCheckError(
          `Operator '${name}' must return 'Boolean', got '${typeToString(ret)}'.`,
          stmt.identifier
        );
      }
    };

    if (declaredReturn) {
      if (!isAssignable(bodyType, declaredReturn, this.conformsTo)) {
        throw new TypeCheckError(
          `Function '${name}' declared return type '${typeToString(declaredReturn)}', but body evaluates to '${typeToString(bodyType)}'.`,
          stmt.identifier
        );
      }
      this.recordCoercion(stmt.body, bodyType, declaredReturn);
      checkOpReturn(declaredReturn);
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
        const merged = commonType(inferred, allReturns[i].type, this.conformsTo, this.commonTraitAncestor);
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

    const ownerType = this.currentStruct ?? this.currentEnum;
    if (isMethod && ownerType) {
      const table = stmt.isStatic ? ownerType.staticMethods : ownerType.methods;

      checkOpReturn(inferred)
      const list = table.get(methodKey);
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
      this.assertNotCapturedInout(target.name, entry, owner, target.token);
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

    if (
      target.object.kind === "Identifier" &&
      !this.scope.lookup(target.object.name) &&
      (this.structs.has(target.object.name) || this.enums.has(target.object.name))
    ) {
      const owner = this.structs.get(target.object.name) ?? this.enums.get(target.object.name)!;
      const field = owner.staticFields.get(prop);
      if (!field) {
        throw new TypeCheckError(`Struct '${owner.name}' has no static field '${prop}'.`, target.name);
      }
      this.assertMemberAccessible(field.setVisibility, owner.name, "field", prop, target.name, "modify");
      if (field.isConst) {
        throw new TypeCheckError(`Cannot reassign static constant field '${owner.name}.${prop}'.`, opToken);
      }
      this.exprTypes.set(target, field.type);
      return field.type;
    }

    let stName: string;
    let field: FieldInfo | undefined;

    if (this.initializingFieldOrder !== undefined && target.object.kind === "ThisExpr") {
      stName = this.currentStruct!.name;
      this.exprTypes.set(target.object, { kind: "Struct", name: stName });
      field = this.checkThisFieldInInit(target.name);
    } else if (this.initAssigned && target.object.kind === "ThisExpr") {
      stName = this.currentStruct!.name;
      this.exprTypes.set(target.object, { kind: "Struct", name: stName });
      field = this.currentStruct!.fields.get(prop);
      if (field && !this.initAssigned.has(prop) && field.type.kind !== "Optional") {
        throw new TypeCheckError(
          `Field '${prop}' cannot be modified before it is initialized in 'init'.`,
          target.name
        );
      }
    } else {
      const objType = this.checkExpr(target.object);

      if (objType.kind === "Tuple") {
        if (!/^\d+$/.test(prop)) {
          throw new TypeCheckError(`Cannot assign to property '.${prop}' of tuple '${typeToString(objType)}'.`, target.name);
        }
        const idx = Number(prop);
        if (idx < 0 || idx >= objType.elements.length) {
          throw new TypeCheckError(`Tuple index '.${prop}' out of bounds for '${typeToString(objType)}'.`, target.name);
        }
        this.checkMutableTarget(target.object, "mutate element of", opToken);
        const elemType = objType.elements[idx];
        this.exprTypes.set(target, elemType);
        return elemType;
      }

      if (objType.kind !== "Struct") {
        throw new TypeCheckError(`Cannot assign to property of non-struct type '${typeToString(objType)}'.`, opToken);
      }
      this.checkMutableTarget(target.object, "mutate field of", opToken);
      stName = objType.name;
      field = this.structs.get(stName)?.fields.get(prop);
    }

    if (!field) {
      throw new TypeCheckError(`Struct '${stName}' has no mutable field '${prop}'.`, target.name);
    }
    this.assertMemberAccessible(field.setVisibility, stName, "field", prop, target.name, "modify");
    if (field.isConst) {
      throw new TypeCheckError(`Cannot reassign constant field '${prop}'.`, opToken);
    }
    this.exprTypes.set(target, field.type);
    this.recordHover(
      target.name,
      "field",
      `${this.visPrefix(field.getVisibility)}let ${stName}.${prop}: ${typeToString(field.type)}`,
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
        if (
          left.kind === "Tuple" &&
          right.kind === "Tuple" &&
          typeEquals(left, right) &&
          isOrdered(left)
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
          isAssignable(left, right, this.conformsTo) ||
          isAssignable(right, left, this.conformsTo)
        ) {
          return Types.Boolean;
        }
        return fail();

      // Logical
      case TokenType.AMP_AMP:
      case TokenType.PIPE_PIPE:
        if (isAssignable(left, Types.Boolean, this.conformsTo) && isAssignable(right, Types.Boolean, this.conformsTo)) {
          return Types.Boolean;
        }
        return fail();

      // Membership
      case TokenType.IN:
        if ((right.kind === "List" || right.kind === "Set" || right.kind === "Deque" || right.kind === "Heap")
          && isAssignable(left, right.element, this.conformsTo)) {
          return Types.Boolean;
        }
        if (right.kind === "Map" && isAssignable(left, right.key, this.conformsTo)) return Types.Boolean;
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
        if (!isAssignable(elType, expectedElem, this.conformsTo)) {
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
        const merged = commonType(acc, elType, this.conformsTo, this.commonTraitAncestor);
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
    token: Token,
    expectedInout?: readonly boolean[]
  ): void {
    if (args.length !== expectedParams.length) {
      throw new TypeCheckError(
        `Expected ${expectedParams.length} argument(s) for '${label}', got ${args.length}.`,
        token
      );
    }
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      const argIsInout = arg.kind === "InoutArg";
      const paramIsInout = Boolean(expectedInout?.[i]);

      if (argIsInout && !paramIsInout) {
        throw new TypeCheckError(
          `Argument ${i + 1} of '${label}' is passed as 'inout', but parameter ${i + 1} is not 'inout'.`,
          arg.token
        );
      }
      if (!argIsInout && paramIsInout) {
        throw new TypeCheckError(
          `Argument ${i + 1} of '${label}' must be passed with 'inout'.`,
          token
        );
      }
      if (argIsInout) {
        const argType = this.checkInoutTarget(arg.target, arg.token);
        this.exprTypes.set(arg, argType);
        if (!typeEquals(argType, expectedParams[i])) {
          throw new TypeCheckError(
            `Inout argument ${i + 1} of '${label}' requires exact type '${typeToString(expectedParams[i])}', got '${typeToString(argType)}'.`,
            arg.token
          );
        }
      } else {
        const argType = this.checkExpr(arg, expectedParams[i]);
        if (!isAssignable(argType, expectedParams[i], this.conformsTo)) {
          throw new TypeCheckError(
            `Argument ${i + 1} of '${label}': cannot assign '${typeToString(argType)}' to '${typeToString(expectedParams[i])}'.`,
            token
          );
        }
        this.recordCoercion(arg, argType, expectedParams[i]);
      }
    }
    this.checkInoutAliasing(args);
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

    const inoutParams = this.extractInoutParams(expr.params);
    if (expectedFn && !inoutModesEqual(inoutParams, expectedFn.inoutParams, expr.params.length)) {
      throw new TypeCheckError(
        `Lambda 'inout' parameter modifiers do not match expected type '${typeToString(expectedFn)}'.`,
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
    const prevMutating = this.inMutatingMethod;
    const prevInitAssigned = this.initAssigned;


    this.scope = new Scope(prevScope);
    this.funcParamScopes.push(this.scope);
    this.currentMethodName = prevMethodName ? "<closure>" : undefined;
    this.loopStack = [];
    this.tryCatchStack = [];
    this.inFinallyDepth = 0;
    this.inMutatingMethod = false;
    this.initAssigned = undefined;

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
          const isInout = Boolean(param.isInout);
          if (
            !this.scope.define(param.name.lexeme, {
              type: paramTypes[i],
              isConst: !isInout,
              ...(isInout ? { isInout: true } : {}),
            })
          ) {
            throw new TypeCheckError(`Duplicate parameter '${param.name.lexeme}'.`, param.name);
          }
          this.recordHover(
            param.name,
            "parameter",
            `${isInout ? "inout " : ""}${param.name.lexeme}: ${typeToString(paramTypes[i])}`
          );
        }
      });

      bodyType = this.checkExpr(expr.body, targetReturn);
    } finally {
      this.funcStack.pop();
      this.scope = prevScope;
      this.funcParamScopes.pop();
      this.loopStack = prevLoops;
      this.tryCatchStack = prevTryStack;
      this.inFinallyDepth = prevFinallyDepth;
      this.currentMethodName = prevMethodName;
      this.inMutatingMethod = prevMutating;
      this.initAssigned = prevInitAssigned;
    }

    let resolvedThrows = declaredThrows;
    if (fnCtx.unhandledThrows.length > 0) {
      let combinedName: string | undefined =
        declaredThrows && (declaredThrows.kind === "Struct" || declaredThrows.kind === "Trait" || declaredThrows.kind === "Enum")
          ? declaredThrows.name
          : undefined;
      for (const u of fnCtx.unhandledThrows) {
        if (u.type.kind === "Struct" || u.type.kind === "Trait" || u.type.kind === "Enum") {
          combinedName = combinedName
            ? this.commonTraitAncestor(combinedName, u.type.name)
            : u.type.name;
        }
      }
      const lcaName = combinedName ?? "Error";
      const lcaType: Type = this.structs.has(lcaName)
        ? { kind: "Struct", name: lcaName }
        : this.enums.has(lcaName)
          ? { kind: "Enum", name: lcaName }
          : { kind: "Trait", name: lcaName };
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
        if (!isAssignable(bodyType, targetReturn, this.conformsTo)) {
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
            this.conformsTo,
            this.commonTraitAncestor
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
      ...(inoutParams ? { inoutParams } : {}),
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
        if (!isRepresentationSubtype(expectedParams[i], cbType.params[i], this.conformsTo)) {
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
        if (!isRepresentationSubtype(cbType.returnType, expectedRet, this.conformsTo)) {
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
      if (accTarget && isAssignable(initType, accTarget, this.conformsTo)) {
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

    if (prop === "count" && (objType.kind === "List" || objType.kind === "Vector" || objType.kind === "Set")) {
      if (expr.args.length !== 1) {
        throw new TypeCheckError(`Expected 1 argument for 'count', got ${expr.args.length}.`, expr.token);
      }
      checkCallback(expr.args[0], [elemType], Types.Boolean);
      recordMethodHover(`${typeToString(objType)}.count((${typeToString(elemType)}) -> Boolean): Int`);
      return Types.Int;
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

    if (prop === "zip" && (objType.kind === "List" || objType.kind === "Vector")) {
      if (expr.args.length !== 1) {
        throw new TypeCheckError(`Expected 1 argument for 'zip', got ${expr.args.length}.`, expr.token);
      }
      const otherType = this.checkExpr(expr.args[0]);
      if (otherType.kind !== "List" && otherType.kind !== "Vector") {
        throw new TypeCheckError(
          `Method 'zip' expects a List or Vector argument, got '${typeToString(otherType)}'.`,
          expr.token
        );
      }
      const ret: Type = {
        kind: "List",
        element: { kind: "Tuple", elements: [elemType, otherType.element] },
      };
      recordMethodHover(`${typeToString(objType)}.zip(${typeToString(otherType)}): ${typeToString(ret)}`);
      return ret;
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
    if (this.scope.lookup(name) || this.structs.has(name) || this.traits.has(name) || this.enums.has(name)) return undefined;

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
      case "IntLit": return (expr.value < -2147483648n || expr.value > 2147483647n) ? Types.BigInt : Types.Int;
      case "FloatLit": {
        const target = unwrapOptional(expected);
        if (target?.kind === "Primitive" && target.name === "Float") {
          return Types.Float;
        }
        return Types.Double;
      }
      case "ComplexLit": return Types.Complex;
      case "StringLit": return Types.String;
      case "StringInterp": {
        for (const part of expr.parts) {
          const partType = this.checkExpr(part);
          if (partType.kind === "Primitive" && (partType.name === "Void" || partType.name === "Never")) {
            throw new TypeCheckError(
              `Cannot interpolate expression of type '${partType.name}' into a String.`,
              expr.token
            );
          }
        }
        return Types.String;
      }
      case "BooleanLit": return Types.Boolean;
      case "NoneLit": return Types.None;
      case "Grouping": return this.checkExpr(expr.expr, expected);
      case "TupleLit": {
        const target = unwrapOptional(expected);
        const expectedElems =
          target?.kind === "Tuple" && target.elements.length === expr.elements.length
            ? target.elements
            : undefined;
        const elements = expr.elements.map((el, i) => {
          const exp = expectedElems?.[i];
          const t = this.checkExpr(el, exp);
          if (t.kind === "Primitive" && (t.name === "Void" || t.name === "Never")) {
            throw new TypeCheckError(`Tuple element cannot have type '${t.name}'.`, expr.token);
          }
          if (!exp && t.kind === "Primitive" && t.name === "None") {
            throw new TypeCheckError(
              "Cannot infer type of 'None' inside a tuple; add an explicit tuple type annotation.",
              expr.token
            );
          }
          if (exp) {
            if (!isAssignable(t, exp, this.conformsTo)) {
              throw new TypeCheckError(
                `Tuple element ${i} of type '${typeToString(t)}' is not assignable to '${typeToString(exp)}'.`,
                expr.token
              );
            }
            this.recordCoercion(el, t, exp);
            return exp;
          }
          return t;
        });
        return { kind: "Tuple", elements };
      }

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
            if (!isAssignable(k, expectedKey, this.conformsTo)) {
              throw new TypeCheckError(
                `Map key of type '${typeToString(k)}' is not assignable to '${typeToString(expectedKey)}'.`,
                expr.token
              );
            }
          } else if (!keyType) {
            keyType = k;
          } else {
            const mergedK = commonType(keyType, k, this.conformsTo, this.commonTraitAncestor);
            if (!mergedK) {
              throw new TypeCheckError(
                `Incompatible Map key types: '${typeToString(keyType)}' and '${typeToString(k)}'.`,
                expr.token
              );
            }
            keyType = mergedK;
          }

          if (expectedVal) {
            if (!isAssignable(v, expectedVal, this.conformsTo)) {
              throw new TypeCheckError(
                `Map value of type '${typeToString(v)}' is not assignable to '${typeToString(expectedVal)}'.`,
                expr.token
              );
            }
          } else if (!valType) {
            valType = v;
          } else {
            const mergedV = commonType(valType, v, this.conformsTo, this.commonTraitAncestor);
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
            inStruct: Boolean(this.currentStruct || this.currentEnum),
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
            ? { kind: "Function", params: chosen.params, ...(chosen.inoutParams ? { inoutParams: chosen.inoutParams } : {}), returnType: chosen.returnType, throwsType: chosen.throwsType, hasParens: true }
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
        this.assertNotCapturedInout(expr.name, entry, owner, expr.token);
        this.recordVarRead(expr.name, owner);
        if (entry.type.kind === "Function" && entry.type.hasParens === false) {
          return entry.type.returnType;
        }
        return entry.type;
      }

      case "ThisExpr": {
        if (this.inStaticMethod || (!this.currentStruct && !this.currentEnum)) {
          throw new TypeCheckError("'this' can only be used inside an instance method.", expr.token);
        }
        if (this.currentEnum) {
          this.recordHover(expr.token, "enum", `this: ${this.currentEnum.name}`, this.currentEnum.doc);
          return { kind: "Enum", name: this.currentEnum.name };
        }
        if (this.initializingFieldOrder !== undefined) {
          throw new TypeCheckError(
            "Cannot use 'this' directly inside a field initializer; only already-initialized fields ('this.field') may be accessed.",
            expr.token
          );
        }
        this.checkAllFieldsInitialized(expr.token, "use 'this'");
        this.recordHover(expr.token, "struct", `this: ${this.currentStruct!.name}`, this.currentStruct!.doc);
        return { kind: "Struct", name: this.currentStruct!.name };
      }

      case "MemberAccess": {
        if (
          expr.object.kind === "Identifier" &&
          !this.scope.lookup(expr.object.name) &&
          this.structs.has(expr.object.name)
        ) {
          return this.resolveStaticMember(expr.object.name, expr, expected);
        }
        if (
          expr.object.kind === "Identifier" &&
          !this.scope.lookup(expr.object.name) &&
          this.enums.has(expr.object.name)
        ) {
          return this.resolveEnumStaticOrVariant(expr.object.name, expr, expected);
        }
        if (this.initializingFieldOrder !== undefined && expr.object.kind === "ThisExpr") {
          const stType: Type = { kind: "Struct", name: this.currentStruct!.name };
          this.exprTypes.set(expr.object, stType);
          const field = this.checkThisFieldInInit(expr.name);
          this.recordHover(expr.name, "field", `${this.visPrefix(field.getVisibility)}${field.isConst ? "const" : "let"} ${this.currentStruct!.name}.${expr.name.lexeme}: ${typeToString(field.type)}`, field.doc);
          return field.type;
        }
        if (this.initAssigned && expr.object.kind === "ThisExpr") {
          const st = this.currentStruct!;
          const prop = expr.name.lexeme;
          this.exprTypes.set(expr.object, { kind: "Struct", name: st.name });
          const field = st.fields.get(prop);
          if (field) {
            if (!this.initAssigned.has(prop) && field.type.kind !== "Optional") {
              throw new TypeCheckError(`Field '${prop}' cannot be read before it is initialized in 'init'.`, expr.name);
            }
            return field.type;
          }
          this.checkAllFieldsInitialized(expr.name, `access '${prop}' on 'this'`);
          return this.resolveMemberOnType({ kind: "Struct", name: st.name }, expr, expected);
        }
        const objType = this.checkExpr(expr.object);
        return this.resolveMemberOnType(objType, expr, expected);
      }

      case "FunctionCall": {
        const builtCollection = this.checkCollectionConstructor(expr, expected);
        if (builtCollection) return builtCollection;

        // Struct constructor call
        if (expr.object.kind === "Identifier" && !this.scope.lookup(expr.object.name)) {
          if (this.traits.has(expr.object.name)) {
            throw new TypeCheckError(
              `Cannot instantiate trait '${expr.object.name}' directly.`,
              expr.object.token
            );
          }
          if (this.enums.has(expr.object.name)) {
            throw new TypeCheckError(
              `Cannot call enum '${expr.object.name}' directly; construct a variant like '${expr.object.name}.Variant'.`,
              expr.object.token
            );
          }
          if (this.structs.has(expr.object.name)) {
            const stName = expr.object.name;
            const stInfo = this.structs.get(stName)!;
            const initOverloads = stInfo.methods.get("init") ?? [];
            if (this.initStack.length > 0) {
              this.recordHoistedRef(`struct:${stName}`, stName, this.initStack[0].scope, expr.object.token);
            }
            if (initOverloads.length === 0) {
              this.checkCallArgs(expr.args, [], stName, expr.token);
              this.resolvedNames.set(expr, "");
              this.recordHover(expr.object.token, "struct", `struct ${stName}()`, stInfo.doc);
            } else {
              const chosen = this.resolveOverload(initOverloads, expr.args, stName, expr.token);
              this.assertMemberAccessible(chosen.visibility, stName, "constructor", "init", expr.token);
              if (chosen.throwsType) this.recordThrownError(chosen.throwsType, expr.token);
              this.resolvedNames.set(expr, chosen.mangledName);
              this.recordHover(expr.object.token, "struct", this.formatOverloadSig(stName, chosen, "struct "), chosen.doc ?? stInfo.doc);
            }
            return { kind: "Struct", name: stName };
          }
        }

        // Overloaded free function call
        if (expr.object.kind === "Identifier") {
          const found = this.scope.lookupWithOwner(expr.object.name);
          if (found?.entry.overloads) {
            const { entry, owner } = found;
            const callable = entry.overloads!.filter((o) => o.hasParens);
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

        if (expr.object.kind === "MemberAccess") {
          // Static method call
          if (
            expr.object.object.kind === "Identifier" &&
            !this.scope.lookup(expr.object.object.name) &&
            this.structs.has(expr.object.object.name)
          ) {
            return this.resolveStaticMethodCall(expr.object.object.name, expr);
          }
          if (
            expr.object.object.kind === "Identifier" &&
            !this.scope.lookup(expr.object.object.name) &&
            this.enums.has(expr.object.object.name)
          ) {
            return this.resolveEnumStaticMethodCall(expr.object.object.name, expr);
          }

          // Calling a function-typed field inside a field initializer
          if (this.initializingFieldOrder !== undefined && expr.object.object.kind === "ThisExpr") {
            const field = this.checkThisFieldInInit(expr.object.name);
            this.exprTypes.set(expr.object.object, { kind: "Struct", name: this.currentStruct!.name });
            if (field.type.kind !== "Function") {
              throw new TypeCheckError(`Cannot call value of non-function type '${typeToString(field.type)}'.`, expr.token);
            }
            if (field.type.throwsType) this.recordThrownError(field.type.throwsType, expr.token);
            this.checkCallArgs(expr.args, field.type.params, expr.object.name.lexeme, expr.token, field.type.inoutParams);
            return field.type.returnType;
          }

          // Calling a function-typed field or method on `this` inside `init`
          if (this.initAssigned && expr.object.object.kind === "ThisExpr") {
            const st = this.currentStruct!;
            const prop = expr.object.name.lexeme;
            const field = st.fields.get(prop);
            if (field) {
              this.exprTypes.set(expr.object.object, { kind: "Struct", name: st.name });
              if (!this.initAssigned.has(prop) && field.type.kind !== "Optional") {
                throw new TypeCheckError(`Field '${prop}' cannot be read before it is initialized in 'init'.`, expr.object.name);
              }
              if (field.type.kind !== "Function") {
                throw new TypeCheckError(`Cannot call value of non-function type '${typeToString(field.type)}'.`, expr.token);
              }
              if (field.type.throwsType) this.recordThrownError(field.type.throwsType, expr.token);
              this.checkCallArgs(expr.args, field.type.params, prop, expr.token, field.type.inoutParams);
              return field.type.returnType;
            }
            this.checkAllFieldsInitialized(expr.object.name, `call method '${prop}' on 'this'`);
          }

          const objType = this.checkExpr(expr.object.object);
          const prop = expr.object.name.lexeme;
          const hoResult = this.checkHigherOrderMethodCall(objType, expr, expected);
          if (hoResult) return hoResult;

          if (objType.kind === "Struct") {
            const st = this.structs.get(objType.name)!;
            if (!st.fields.has(prop)) {
              const callable = (st.methods.get(prop) ?? []).filter((m) => m.hasParens);
              if (callable.length > 0) {
                const chosen = this.resolveOverload(callable, expr.args, `${objType.name}.${prop}`, expr.token);
                this.assertMemberAccessible(chosen.visibility, st.name, "method", prop, expr.object.name);
                if (chosen.isMutating) {
                  this.checkMutableTarget(expr.object.object, `call mutating method '${prop}' on`, expr.object.name);
                }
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
          } else if (objType.kind === "Trait") {
            const callable = this.lookupTraitMethods(objType.name, prop).filter((m) => m.hasParens);
            if (callable.length > 0) {
              const chosen = this.resolveOverload(callable, expr.args, `${objType.name}.${prop}`, expr.token);
              if (chosen.isMutating) {
                this.checkMutableTarget(expr.object.object, `call mutating method '${prop}' on`, expr.object.name);
              }
              if (chosen.throwsType) this.recordThrownError(chosen.throwsType, expr.token);
              this.resolvedNames.set(expr.object, chosen.mangledName);
              this.recordHover(expr.object.name, "method", this.formatOverloadSig(`${objType.name}.${prop}`, chosen), chosen.doc);
              return chosen.returnType!;
            }
          } else if (objType.kind === "Enum") {
            const en = this.enums.get(objType.name)!;
            const callable = (en.methods.get(prop) ?? []).filter((m) => m.hasParens);
            if (callable.length > 0) {
              const chosen = this.resolveOverload(callable, expr.args, `${objType.name}.${prop}`, expr.token);
              this.assertMemberAccessible(chosen.visibility, en.name, "method", prop, expr.object.name);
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
          this.checkCallArgs(expr.args, callee.params, prop, expr.token, callee.inoutParams);
          return callee.returnType;
        }

        const callee = this.checkExpr(expr.object);
        if (callee.kind !== "Function") {
          throw new TypeCheckError(`Cannot call value of non-function type '${typeToString(callee)}'.`, expr.token);
        }
        if (callee.throwsType) this.recordThrownError(callee.throwsType, expr.token);
        this.checkCallArgs(expr.args, callee.params, "function", expr.token, callee.inoutParams);
        return callee.returnType;
      }

      case "InoutArg": throw new TypeCheckError("'inout' can only be used as a function call argument.", expr.token);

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
          this.assertNotCapturedInout(expr.target.name, entry, owner, expr.token);
          this.recordVarRead(expr.target.name, owner);
          const valueType = this.checkExpr(expr.value, entry.type);
          if (!isAssignable(valueType, entry.type, this.conformsTo)) {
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
          if (!isAssignable(valueType, slotType, this.conformsTo)) {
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

          // Static field assignment
          if (
            expr.target.object.kind === "Identifier" &&
            !this.scope.lookup(expr.target.object.name) &&
            (this.structs.has(expr.target.object.name) || this.enums.has(expr.target.object.name))
          ) {
            const owner = this.structs.get(expr.target.object.name) ?? this.enums.get(expr.target.object.name)!;
            const field = owner.staticFields.get(prop);
            if (!field) {
              throw new TypeCheckError(`Struct '${owner.name}' has no static field '${prop}'.`, expr.target.name);
            }
            this.assertMemberAccessible(field.setVisibility, owner.name, "field", prop, expr.target.name, "modify");
            if (field.isConst) {
              throw new TypeCheckError(`Cannot reassign static constant field '${owner.name}.${prop}'.`, expr.token);
            }
            const valueType = this.checkExpr(expr.value, field.type);
            if (!isAssignable(valueType, field.type, this.conformsTo)) {
              throw new TypeCheckError(`Cannot assign '${typeToString(valueType)}' to '${typeToString(field.type)}'.`, expr.token);
            }
            this.recordCoercion(expr.value, valueType, field.type);
            this.exprTypes.set(expr.target, field.type);
            return field.type;
          }

          // Inside `init(...)`: allows initializing uninitialized `const` and `let` fields
          if (this.initAssigned && expr.target.object.kind === "ThisExpr") {
            const st = this.currentStruct!;
            this.exprTypes.set(expr.target.object, { kind: "Struct", name: st.name });
            const field = st.fields.get(prop);
            if (!field) {
              throw new TypeCheckError(`Struct '${st.name}' has no field '${prop}'.`, expr.target.name);
            }
            if (field.isConst && this.initAssigned.has(prop)) {
              throw new TypeCheckError(`Cannot reassign constant field '${prop}'.`, expr.token);
            }
            // Check RHS *before* marking `prop` initialized so `this.x = this.x;` is caught
            const valueType = this.checkExpr(expr.value, field.type);
            if (!isAssignable(valueType, field.type, this.conformsTo)) {
              throw new TypeCheckError(`Cannot assign '${typeToString(valueType)}' to '${typeToString(field.type)}'.`, expr.token);
            }
            this.recordCoercion(expr.value, valueType, field.type);
            this.initAssigned.add(prop);
            this.exprTypes.set(expr.target, field.type);
            this.recordHover(
              expr.target.name,
              "field",
              `${this.visPrefix(field.getVisibility)}${field.isConst ? "const" : "let"} ${st.name}.${prop}: ${typeToString(field.type)}`,
              field.doc
            );
            return field.type;
          }

          let stName: string;
          let field: FieldInfo | undefined;

          if (this.initializingFieldOrder !== undefined && expr.target.object.kind === "ThisExpr") {
            stName = this.currentStruct!.name;
            this.exprTypes.set(expr.target.object, { kind: "Struct", name: stName });
            field = this.checkThisFieldInInit(expr.target.name);
          } else {
            const objType = this.checkExpr(expr.target.object);
            if (objType.kind === "Tuple") {
              if (!/^\d+$/.test(prop)) {
                throw new TypeCheckError(`Cannot assign to property '.${prop}' of tuple '${typeToString(objType)}'.`, expr.target.name);
              }
              const idx = Number(prop);
              if (idx < 0 || idx >= objType.elements.length) {
                throw new TypeCheckError(`Tuple index '.${prop}' out of bounds for '${typeToString(objType)}'.`, expr.target.name);
              }
              this.checkMutableTarget(expr.target.object, "assign to element of", expr.token);
              const elemType = objType.elements[idx];
              this.exprTypes.set(expr.target, elemType);
              const valueType = this.checkExpr(expr.value, elemType);
              if (!isAssignable(valueType, elemType, this.conformsTo)) {
                throw new TypeCheckError(
                  `Cannot assign '${typeToString(valueType)}' to tuple element of type '${typeToString(elemType)}'.`,
                  expr.token
                );
              }
              this.recordCoercion(expr.value, valueType, elemType);
              return elemType;
            }
            if (objType.kind !== "Struct") {
              throw new TypeCheckError(`Cannot assign to property of non-struct type '${typeToString(objType)}'.`, expr.token);
            }
            this.checkMutableTarget(expr.target.object, "assign to field of", expr.token);
            stName = objType.name;
            field = this.structs.get(stName)?.fields.get(prop);
          }

          if (!field) {
            throw new TypeCheckError(`Struct '${stName}' has no mutable field '${prop}'.`, expr.target.name);
          }
          this.assertMemberAccessible(field.setVisibility, stName, "field", prop, expr.target.name, "modify");
          if (field.isConst) {
            throw new TypeCheckError(`Cannot reassign constant field '${prop}'.`, expr.token);
          }
          this.exprTypes.set(expr.target, field.type);
          const valueType = this.checkExpr(expr.value, field.type);
          if (!isAssignable(valueType, field.type, this.conformsTo)) {
            throw new TypeCheckError(`Cannot assign '${typeToString(valueType)}' to '${typeToString(field.type)}'.`, expr.token);
          }
          this.recordCoercion(expr.value, valueType, field.type);
          this.recordHover(
            expr.target.name,
            "field",
            `${this.visPrefix(field.getVisibility)}let ${stName}.${prop}: ${typeToString(field.type)}`,
            field.doc
          );
          return field.type;
        }
        throw new TypeCheckError(`Assignment to '${expr.target.kind}' is not implemented yet.`, expr.token);
      }

      case "CompoundAssign": {
        const targetType = this.checkAssignTarget(expr.target, expr.token);
        const valueType = this.checkExpr(expr.value);
        const resultType =
          this.resolveBinaryOperator(expr, expr.operator, targetType, valueType, undefined, expr.value) ??
          this.checkBinary(expr.operator, targetType, valueType);
        if (!isAssignable(resultType, targetType, this.conformsTo)) {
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

      case "WithExpr": {
        const targetType = this.checkExpr(expr.target, expected);
        if (targetType.kind !== "Struct") {
          throw new TypeCheckError(
            `'with' can only be used on struct values, got '${typeToString(targetType)}'.`,
            expr.token
          );
        }
        const st = this.structs.get(targetType.name)!;
        const seen = new Set<string>();
        for (const upd of expr.updates) {
          const prop = upd.name.lexeme;
          if (seen.has(prop)) {
            throw new TypeCheckError(`Duplicate field '${prop}' in 'with' expression.`, upd.name);
          }
          seen.add(prop);
          const field = st.fields.get(prop);
          if (!field) {
            throw new TypeCheckError(`Struct '${st.name}' has no field '${prop}'.`, upd.name);
          }
          // Respect write visibility, while intentionally allowing `const` fields
          this.assertMemberAccessible(field.setVisibility, st.name, "field", prop, upd.name);
          const valType = this.checkExpr(upd.value, field.type);
          if (!isAssignable(valType, field.type, this.conformsTo)) {
            throw new TypeCheckError(
              `Cannot assign '${typeToString(valType)}' to field '${prop}' of type '${typeToString(field.type)}'.`,
              upd.name
            );
          }
          this.recordCoercion(upd.value, valType, field.type);
          this.recordHover(upd.name, "field", `${field.isConst ? "const" : "let"} ${st.name}.${prop}: ${typeToString(field.type)}`, field.doc);
        }
        return targetType;
      }

      case "EnumInit": {
        const enumName = expr.enumName.lexeme;
        const varName = expr.variant.lexeme;
        if (this.scope.lookup(enumName) || !this.enums.has(enumName)) {
          throw new TypeCheckError(`'${enumName}' is not an enum.`, expr.enumName);
        }
        const en = this.enums.get(enumName)!;
        const variant = en.variants.get(varName);
        if (!variant) {
          throw new TypeCheckError(`Enum '${enumName}' has no variant '${varName}'.`, expr.variant);
        }
        if (!variant.hasFields) {
          throw new TypeCheckError(`Unit variant '${enumName}.${varName}' takes no fields; omit '{}'.`, expr.variant);
        }
        if (this.initStack.length > 0) {
          this.recordHoistedRef(`enum:${enumName}`, enumName, this.initStack[0].scope, expr.enumName);
        }
        const provided = new Set<string>();
        for (const f of expr.fields) {
          const fName = f.name.lexeme;
          if (provided.has(fName)) {
            throw new TypeCheckError(`Duplicate field '${fName}' in '${enumName}.${varName}'.`, f.name);
          }
          provided.add(fName);
          const expectedField = variant.fields.get(fName);
          if (!expectedField) {
            throw new TypeCheckError(`Variant '${enumName}.${varName}' has no field '${fName}'.`, f.name);
          }
          const valType = this.checkExpr(f.value, expectedField.type);
          if (!isAssignable(valType, expectedField.type, this.conformsTo)) {
            throw new TypeCheckError(
              `Cannot assign '${typeToString(valType)}' to field '${fName}' of type '${typeToString(expectedField.type)}'.`,
              f.name
            );
          }
          this.recordCoercion(f.value, valType, expectedField.type);
        }
        for (const [fName, fInfo] of variant.fields) {
          if (!provided.has(fName) && fInfo.type.kind !== "Optional") {
            throw new TypeCheckError(
              `Missing required field '${fName}' for variant '${enumName}.${varName}'.`,
              expr.variant
            );
          }
        }
        this.recordHover(expr.enumName, "enum", `enum ${en.name}`, en.doc);
        this.recordHover(expr.variant, "field", `${en.name}.${varName}`, variant.doc);
        return { kind: "Enum", name: enumName };
      }

      case "Binary": {
        const left = this.checkExpr(expr.left);
        const right = this.checkExpr(expr.right);
        const custom = this.resolveBinaryOperator(expr, expr.operator, left, right, expr.left, expr.right);
        if (custom) return custom;
        return this.checkBinary(expr.operator, left, right);
      }

      case "ApproxEqual": {
        const left = this.checkExpr(expr.left);
        const right = this.checkExpr(expr.right);
        const tol = this.checkExpr(expr.tolerance);
        const custom = this.resolveApproxEqualOperator(
          expr, expr.operator, left, right, tol, expr.left, expr.right, expr.tolerance
        );
        if (custom) return custom;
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
        const custom = this.resolveUnaryOperator(expr, expr.operator, operand, expr.operand);
        if (custom) return custom;
        switch (expr.operator.type) {
          case TokenType.PLUS:
          case TokenType.MINUS:
            if (isNumeric(operand) || operand.kind === "Vector" || operand.kind === "Matrix") {
              return operand;
            }
            break;
          case TokenType.BANG:
          case TokenType.NOT:
            if (isAssignable(operand, Types.Boolean, this.conformsTo)) return Types.Boolean;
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
          if (idxTypes.length !== 1 || !isAssignable(idxTypes[0], objType.key, this.conformsTo)) {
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
        if (!isAssignable(condType, Types.Boolean, this.conformsTo)) {
          throw new TypeCheckError(`Condition of 'if' must be Boolean, got '${typeToString(condType)}'.`, expr.token);
        }
        const beforeInit = this.initAssigned ? new Set(this.initAssigned) : undefined;
        const successType = this.checkExpr(expr.success, expected);
        if (!expr.fail) {
          if (beforeInit) this.initAssigned = beforeInit;
          return Types.Void;
        }
        const afterSuccess = this.initAssigned ? new Set(this.initAssigned) : undefined;
        if (beforeInit) this.initAssigned = new Set(beforeInit);
        const failType = this.checkExpr(expr.fail, expected ?? successType);
        if (afterSuccess && this.initAssigned) {
          const sNever = successType.kind === "Primitive" && successType.name === "Never";
          const fNever = failType.kind === "Primitive" && failType.name === "Never";
          if (sNever && !fNever) {
          } else if (fNever && !sNever) {
            this.initAssigned = afterSuccess;
          } else {
            this.initAssigned = new Set([...afterSuccess].filter((k) => this.initAssigned!.has(k)));
          }
        }
        const merged = commonType(successType, failType, this.conformsTo, this.commonTraitAncestor);
        if (!merged) {
          throw new TypeCheckError(`Incompatible 'if' branch types: '${typeToString(successType)}' vs '${typeToString(failType)}'.`, expr.token);
        }
        this.recordCoercion(expr.success, successType, merged);
        this.recordCoercion(expr.fail, failType, merged);
        return merged;
      }

      case "While": {
        const condType = this.checkExpr(expr.condition, Types.Boolean);
        if (!isAssignable(condType, Types.Boolean, this.conformsTo)) {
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
          if (expr.destruct) {
            this.bindDestructTarget(expr.destruct, elemType, true);
          } else if (expr.identifier.type !== TokenType.UNDERLINE) {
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
          const bindings = new Map<string, { readonly type: Type; readonly token: Token }>();
          this.checkPattern(arm.pattern, subjectType, bindings, false);

          const prevScope = this.scope;
          this.scope = new Scope(prevScope);
          let armType: Type;
          try {
            for (const [bName, bInfo] of bindings) {
              this.scope.define(bName, { type: bInfo.type, isConst: true });
              this.recordHover(bInfo.token, "const", `const ${bName}: ${typeToString(bInfo.type)}`);
            }

            if (arm.guard) {
              const guardType = this.checkExpr(arm.guard, Types.Boolean);
              if (!isAssignable(guardType, Types.Boolean, this.conformsTo)) {
                throw new TypeCheckError(
                  `Match guard must be Boolean, got '${typeToString(guardType)}'.`,
                  arm.pattern.token
                );
              }
            }

            armType = this.checkExpr(arm.success, expected);
          } finally {
            this.scope = prevScope;
          }

          armResults.push({ expr: arm.success, type: armType });
          if (!resultType) {
            resultType = armType;
          } else {
            const merged = commonType(resultType, armType, this.conformsTo, this.commonTraitAncestor);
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

        const missingDesc = this.findMissingMatchCases(subjectType, expr.arms);
        if (missingDesc !== undefined) {
          if (
            resultType.kind === "Primitive" &&
            (resultType.name === "Void" || resultType.name === "Never")
          ) {
            return Types.Void;
          }
          throw new TypeCheckError(
            `Non-exhaustive 'match' expression (${missingDesc}); handle all cases or add a '_' arm.`,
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
            : { kind: "Trait", name: "Error" };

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
          const next = commonType(merged, armType, this.conformsTo, this.commonTraitAncestor);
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
        ...(node.inoutParams ? { inoutParams: node.inoutParams } : {}),
        returnType: this.resolveTypeNode(node.returnType, true),
        ...(node.throwsType ? { throwsType: this.resolveErrorType(node.throwsType) } : {}),
      };
    } else if (node.kind === "TupleType") {
      base = {
        kind: "Tuple",
        elements: node.elements.map((el) => this.resolveTypeNode(el)),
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

        case TokenType.IDENT: {
          if (this.completionProbe && node.name.lexeme === this.completionProbe) {
            this.probeResult = { kind: "type", allowVoid };
            return Types.Any;
          }
          const typeName = node.name.lexeme;
          const st = this.structs.get(typeName);
          if (st) {
            const trStr = st.directTraits.length > 0 ? ` : ${st.directTraits.join(", ")}` : "";
            this.recordHover(node.name, "struct", `struct ${st.name}${trStr}`, st.doc);
            base = { kind: "Struct", name: typeName };
            break;
          }
          const tr = this.traits.get(typeName);
          if (tr) {
            const pStr = tr.parents.length > 0 ? ` : ${tr.parents.join(", ")}` : "";
            this.recordHover(node.name, "trait", `trait ${tr.name}${pStr}`, tr.doc);
            base = { kind: "Trait", name: typeName };
            break;
          }
          const en = this.enums.get(typeName);
          if (en) {
            const trStr = en.directTraits.length > 0 ? ` : ${en.directTraits.join(", ")}` : "";
            this.recordHover(node.name, "enum", `enum ${en.name}${trStr}`, en.doc);
            base = { kind: "Enum", name: typeName };
            break;
          }
          throw new TypeCheckError(`Unknown type '${typeName}'.`, node.name);
        }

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
      const next = commonType(merged, loop.breaks[i].type, this.conformsTo, this.commonTraitAncestor);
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

  private checkPattern(
    pat: Pattern,
    subjectType: Type,
    bindings: Map<string, { readonly type: Type; readonly token: Token }>,
    inOrPat: boolean
  ): void {
    const bindVar = (tok: Token, type: Type): void => {
      if (inOrPat) {
        throw new TypeCheckError(
          `Variable binding '${tok.lexeme}' is not allowed inside '|' or-patterns.`,
          tok
        );
      }
      if (bindings.has(tok.lexeme)) {
        throw new TypeCheckError(`Duplicate pattern binding '${tok.lexeme}' in match arm.`, tok);
      }
      bindings.set(tok.lexeme, { type, token: tok });
    };

    switch (pat.kind) {
      case "WildcardPat":
        return;

      case "LiteralPat": {
        const litType = this.checkExpr(pat.expr, subjectType);
        if (!isAssignable(litType, subjectType, this.conformsTo)) {
          throw new TypeCheckError(
            `Pattern of type '${typeToString(litType)}' cannot match value of type '${typeToString(subjectType)}'.`,
            pat.token
          );
        }
        return;
      }

      case "BindingPat": {
        const name = pat.name.lexeme;
        if (this.structs.has(name) || this.traits.has(name) || this.enums.has(name)) {
          const hint = this.enums.has(name)
            ? `'${name}.Variant'`
            : `'_: ${name}' or '${name} {}'`;
          throw new TypeCheckError(
            `Cannot bind variable '${name}' because it names a type; use ${hint} instead.`,
            pat.name
          );
        }
        bindVar(pat.name, subjectType);
        return;
      }

      case "TypedPat": {
        const targetType = this.resolveTypeNode(pat.typeAnnotation);
        const compatible =
          typeEquals(targetType, subjectType) ||
          (subjectType.kind === "Trait" &&
            ((targetType.kind === "Struct" && this.conformsTo(targetType.name, subjectType.name)) ||
              (targetType.kind === "Enum" && this.conformsTo(targetType.name, subjectType.name)) ||
              targetType.kind === "Trait")) ||
          ((subjectType.kind === "Struct" || subjectType.kind === "Enum") &&
            targetType.kind === "Trait" &&
            this.conformsTo(subjectType.name, targetType.name));

        if (!compatible) {
          const hint =
            subjectType.kind === "Optional"
              ? ` Unwrap the optional with 'Some(...: ${typeToString(targetType)})'.`
              : "";
          throw new TypeCheckError(
            `Type pattern ':${typeToString(targetType)}' cannot match value of type '${typeToString(subjectType)}'.${hint}`,
            pat.token
          );
        }

        if (pat.binding) bindVar(pat.binding, targetType);
        return;
      }

      case "SomePat": {
        if (subjectType.kind !== "Optional") {
          throw new TypeCheckError(
            `Pattern 'Some(...)' can only match an Optional type, got '${typeToString(subjectType)}'.`,
            pat.token
          );
        }
        this.checkPattern(pat.inner, subjectType.inner, bindings, inOrPat);
        return;
      }

      case "StructPat": {
        const typeName = pat.typeName.lexeme;
        if (this.enums.has(typeName)) {
          throw new TypeCheckError(
            `Use '${typeName}.Variant { ... }' to destructure enum '${typeName}'.`,
            pat.typeName
          );
        }
        const st = this.structs.get(typeName);
        const tr = this.traits.get(typeName);
        if (!st && !tr) {
          throw new TypeCheckError(`Unknown struct or trait '${typeName}' in pattern.`, pat.typeName);
        }

        if (st) {
          const ok =
            (subjectType.kind === "Struct" && subjectType.name === st.name) ||
            (subjectType.kind === "Trait" && this.conformsTo(st.name, subjectType.name));
          if (!ok) {
            throw new TypeCheckError(
              `Struct pattern '${st.name}' cannot match value of type '${typeToString(subjectType)}'.`,
              pat.typeName
            );
          }
          const trStr = st.directTraits.length > 0 ? ` : ${st.directTraits.join(", ")}` : "";
          this.recordHover(pat.typeName, "struct", `struct ${st.name}${trStr}`, st.doc);
        } else if (tr) {
          const ok =
            subjectType.kind === "Trait" ||
            ((subjectType.kind === "Struct" || subjectType.kind === "Enum") &&
              this.conformsTo(subjectType.name, tr.name));
          if (!ok) {
            throw new TypeCheckError(
              `Trait pattern '${tr.name}' cannot match value of type '${typeToString(subjectType)}'.`,
              pat.typeName
            );
          }
          this.recordHover(pat.typeName, "trait", `trait ${tr.name}`, tr.doc);
        }

        const seen = new Set<string>();
        for (const fp of pat.fields) {
          const prop = fp.field.lexeme;
          if (seen.has(prop)) {
            throw new TypeCheckError(`Duplicate field '${prop}' in '${typeName}' pattern.`, fp.field);
          }
          seen.add(prop);

          let fieldType: Type | undefined;
          if (st) {
            const field = st.fields.get(prop);
            if (field) {
              this.assertMemberAccessible(field.getVisibility, st.name, "field", prop, fp.field);
              fieldType = field.type;
              this.recordHover(
                fp.field,
                "field",
                `${this.visPrefix(field.getVisibility)}${field.isConst ? "const" : "let"} ${st.name}.${prop}: ${typeToString(field.type)}`,
                field.doc
              );
            } else {
              const getter = (st.methods.get(prop) ?? []).find((m) => !m.hasParens && !m.isMutating);
              if (getter) {
                this.assertMemberAccessible(getter.visibility, st.name, "method", prop, fp.field);
                if (getter.returnType === undefined) {
                  throw new TypeCheckError(
                    `Getter '${prop}' is referenced before its return type is inferred; add an explicit return type.`,
                    fp.field
                  );
                }
                if (getter.throwsType) this.recordThrownError(getter.throwsType, fp.field);
                fieldType = getter.returnType;
                this.recordHover(fp.field, "method", this.formatOverloadSig(`${st.name}.${prop}`, getter), getter.doc);
              }
            }
          } else if (tr) {
            const getter = this.lookupTraitMethods(tr.name, prop).find((m) => !m.hasParens && !m.isMutating);
            if (getter) {
              if (getter.throwsType) this.recordThrownError(getter.throwsType, fp.field);
              fieldType = getter.returnType!;
              this.recordHover(fp.field, "method", this.formatOverloadSig(`${tr.name}.${prop}`, getter), getter.doc);
            }
          }

          if (!fieldType) {
            throw new TypeCheckError(
              `${st ? "Struct" : "Trait"} '${typeName}' has no readable field or getter '${prop}'.`,
              fp.field
            );
          }

          this.checkPattern(fp.pattern, fieldType, bindings, inOrPat);
        }
        return;
      }

      case "EnumPat": {
        const enumName = pat.enumName.lexeme;
        const varName = pat.variant.lexeme;
        const en = this.enums.get(enumName);
        if (!en) {
          throw new TypeCheckError(`Unknown enum '${enumName}' in pattern.`, pat.enumName);
        }
        const ok =
          (subjectType.kind === "Enum" && subjectType.name === enumName) ||
          (subjectType.kind === "Trait" && this.conformsTo(enumName, subjectType.name));
        if (!ok) {
          throw new TypeCheckError(
            `Enum pattern '${enumName}.${varName}' cannot match value of type '${typeToString(subjectType)}'.`,
            pat.enumName
          );
        }
        const variant = en.variants.get(varName);
        if (!variant) {
          throw new TypeCheckError(`Enum '${enumName}' has no variant '${varName}'.`, pat.variant);
        }
        if (!variant.hasFields && pat.hasBraces) {
          throw new TypeCheckError(
            `Unit variant '${enumName}.${varName}' has no fields; omit '{}'.`,
            pat.variant
          );
        }
        if (variant.hasFields && !pat.hasBraces) {
          throw new TypeCheckError(
            `Payload variant '${enumName}.${varName}' requires '{ ... }' (use '${enumName}.${varName} {}' to ignore fields).`,
            pat.variant
          );
        }
        this.recordHover(pat.enumName, "enum", `enum ${en.name}`, en.doc);
        this.recordHover(pat.variant, "field", `${en.name}.${varName}`, variant.doc);

        const seen = new Set<string>();
        for (const fp of pat.fields) {
          const prop = fp.field.lexeme;
          if (seen.has(prop)) {
            throw new TypeCheckError(`Duplicate field '${prop}' in '${enumName}.${varName}' pattern.`, fp.field);
          }
          seen.add(prop);
          const fInfo = variant.fields.get(prop);
          if (!fInfo) {
            throw new TypeCheckError(`Variant '${enumName}.${varName}' has no field '${prop}'.`, fp.field);
          }
          this.recordHover(fp.field, "field", `${enumName}.${varName}.${prop}: ${typeToString(fInfo.type)}`);
          this.checkPattern(fp.pattern, fInfo.type, bindings, inOrPat);
        }
        return;
      }

      case "TuplePat": {
        if (subjectType.kind !== "Tuple") {
          throw new TypeCheckError(
            `Tuple pattern cannot match value of type '${typeToString(subjectType)}'.`,
            pat.token
          );
        }
        if (subjectType.elements.length !== pat.elements.length) {
          throw new TypeCheckError(
            `Tuple pattern expects ${pat.elements.length} element(s), got ${subjectType.elements.length} in '${typeToString(subjectType)}'.`,
            pat.token
          );
        }
        for (let i = 0; i < pat.elements.length; i++) {
          this.checkPattern(pat.elements[i], subjectType.elements[i], bindings, inOrPat);
        }
        return;
      }

      case "OrPat": {
        for (const sub of pat.patterns) {
          this.checkPattern(sub, subjectType, bindings, true);
        }
        return;
      }
    }
  }

  private isPatternIrrefutable(pat: Pattern, subjectType: Type): boolean {
    switch (pat.kind) {
      case "WildcardPat":
      case "BindingPat":
        return true;

      case "TypedPat": {
        const targetType = this.resolveTypeNode(pat.typeAnnotation);
        return isRepresentationSubtype(subjectType, targetType, this.conformsTo);
      }

      case "StructPat": {
        const typeName = pat.typeName.lexeme;
        const st = this.structs.get(typeName);
        if (!st) {
          const tr = this.traits.get(typeName);
          if (!tr) return false;
          const coversType =
            (subjectType.kind === "Trait" || subjectType.kind === "Struct" || subjectType.kind === "Enum") &&
            this.conformsTo(subjectType.name, tr.name);
          if (!coversType) return false;
          return pat.fields.every((fp) => {
            const getter = this.lookupTraitMethods(tr.name, fp.field.lexeme).find((m) => !m.hasParens && !m.isMutating);
            return getter?.returnType !== undefined && this.isPatternIrrefutable(fp.pattern, getter.returnType);
          });
        }
        if (subjectType.kind !== "Struct" || subjectType.name !== st.name) return false;
        return pat.fields.every((fp) => {
          const field = st.fields.get(fp.field.lexeme);
          const fType =
            field?.type ??
            (st.methods.get(fp.field.lexeme) ?? []).find((m) => !m.hasParens && !m.isMutating)?.returnType;
          return fType !== undefined && this.isPatternIrrefutable(fp.pattern, fType);
        });
      }

      case "TuplePat":
        return (
          subjectType.kind === "Tuple" &&
          subjectType.elements.length === pat.elements.length &&
          pat.elements.every((p, i) => this.isPatternIrrefutable(p, subjectType.elements[i]))
        );

      case "OrPat":
        return pat.patterns.some((p) => this.isPatternIrrefutable(p, subjectType));

      default:
        return false;
    }
  }

  private flattenOrPatterns(pats: readonly Pattern[]): Pattern[] {
    const out: Pattern[] = [];
    const visit = (p: Pattern) => {
      if (p.kind === "OrPat") {
        for (const sub of p.patterns) visit(sub);
      } else {
        out.push(p);
      }
    };
    for (const p of pats) visit(p);
    return out;
  }

  private findMissingInPatterns(subjectType: Type, rawPats: readonly Pattern[]): string | undefined {
    const pats = this.flattenOrPatterns(rawPats);

    if (pats.some((p) => this.isPatternIrrefutable(p, subjectType))) {
      return undefined;
    }

    if (subjectType.kind === "Primitive" && subjectType.name === "Boolean") {
      const hasTrue = pats.some((p) => p.kind === "LiteralPat" && p.expr.kind === "BooleanLit" && p.expr.value);
      const hasFalse = pats.some((p) => p.kind === "LiteralPat" && p.expr.kind === "BooleanLit" && !p.expr.value);
      if (hasTrue && hasFalse) return undefined;
      return !hasTrue && !hasFalse ? "missing 'true' and 'false'" : !hasTrue ? "missing 'true'" : "missing 'false'";
    }

    if (subjectType.kind === "Optional") {
      const hasNone = pats.some((p) => p.kind === "LiteralPat" && p.expr.kind === "NoneLit");
      const someInners = pats
        .filter((p): p is Extract<Pattern, { kind: "SomePat" }> => p.kind === "SomePat")
        .map((p) => p.inner);
      const missingSome =
        someInners.length === 0
          ? "missing 'Some(...)'"
          : this.findMissingInPatterns(subjectType.inner, someInners);

      if (hasNone && missingSome === undefined) return undefined;
      if (!hasNone && missingSome !== undefined) return "missing 'None' and 'Some(...)'";
      return !hasNone ? "missing 'None'" : `in 'Some(...)': ${missingSome}`;
    }

    if (subjectType.kind === "Enum") {
      const en = this.enums.get(subjectType.name);
      if (!en || en.variants.size === 0) return `no cases covered for '${subjectType.name}'`;

      const missing: string[] = [];
      for (const [vName, vInfo] of en.variants) {
        const matching = pats.filter(
          (p): p is Extract<Pattern, { kind: "EnumPat" }> =>
            p.kind === "EnumPat" && p.enumName.lexeme === en.name && p.variant.lexeme === vName
        );
        if (matching.length === 0) {
          missing.push(`${en.name}.${vName}`);
          continue;
        }
        if (vInfo.hasFields) {
          const fullyCovered = matching.some((m) =>
            m.fields.every((fp) => {
              const fInfo = vInfo.fields.get(fp.field.lexeme);
              return fInfo !== undefined && this.isPatternIrrefutable(fp.pattern, fInfo.type);
            })
          );
          if (!fullyCovered) missing.push(`${en.name}.${vName}`);
        }
      }

      if (missing.length === 0) return undefined;
      return `missing variant(s): ${missing.join(", ")}`;
    }

    return `not all cases of '${typeToString(subjectType)}' are covered`;
  }

  private findMissingMatchCases(subjectType: Type, arms: readonly MatchArm[]): string | undefined {
    const unguarded = arms.filter((a) => !a.guard).map((a) => a.pattern);
    return this.findMissingInPatterns(subjectType, unguarded);
  }

  private isAtLeastAsSpecific(a: FuncOverload, b: FuncOverload): boolean {
    return a.params.every((p, i) => isAssignable(p, b.params[i], this.conformsTo));
  }

  private resolveOverload<T extends FuncOverload>(
    candidates: readonly T[],
    args: readonly Expr[],
    label: string,
    token: Token
  ): T {
    const argInout = args.map((a) => a.kind === "InoutArg");
    const arityMatches = candidates.filter(
      (c) =>
        c.params.length === args.length &&
        argInout.every((flag, i) => flag === Boolean(c.inoutParams?.[i]))
    );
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
      this.checkCallArgs(args, only.params, label, token, only.inoutParams);
      return only;
    }

    const argTypes = args.map((arg, i) => {
      const firstParam = arityMatches[0].params[i];
      const sharedExpected = arityMatches.every((c) => typeEquals(c.params[i], firstParam))
        ? firstParam
        : undefined;

      if (arg.kind === "InoutArg") {
        const t = this.checkInoutTarget(arg.target, arg.token);
        this.exprTypes.set(arg, t);
        return t;
      }
      return this.checkExpr(arg, sharedExpected);
    });

    const viable = arityMatches.filter((c) =>
      argTypes.every((argT, i) => argInout[i] ? typeEquals(argT, c.params[i]) : isAssignable(argT, c.params[i], this.conformsTo))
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
      if (!argInout[i])
        this.recordCoercion(args[i], argTypes[i], chosen.params[i]);
    }
    this.checkInoutAliasing(args);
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
          paramsEqual(c.params, target.params, c.inoutParams, target.inoutParams) &&
          c.returnType !== undefined &&
          isAssignable(c.returnType, target.returnType, this.conformsTo) &&
          isThrowsCompatible(c.throwsType, target.throwsType, this.conformsTo)
      );
      if (exact.length === 1) return exact[0];
    }

    throw new TypeCheckError(
      `Ambiguous reference to overloaded '${label}'; add a function type annotation or call it directly.`,
      token
    );
  }

  private lookupTraitMethods(traitName: string, methodName: string): MethodInfo[] {
    const tr = this.traits.get(traitName);
    if (!tr) return [];
    const collected: MethodInfo[] = [];
    for (const name of [traitName, ...tr.allParents]) {
      const list = this.traits.get(name)?.methods.get(methodName);
      if (!list) continue;
      for (const m of list) {
        if (!collected.some((e) => paramsEqual(e.params, m.params, e.inoutParams, m.inoutParams))) collected.push(m);
      }
    }
    return collected;
  }

  private resolveEnumStaticOrVariant(
    enumName: string,
    expr: Extract<Expr, { kind: "MemberAccess" }>,
    expected?: Type
  ): Type {
    const prop = expr.name.lexeme;
    if (this.completionProbe && prop === this.completionProbe) {
      this.probeResult = { kind: "enumMember", enumName, currentOwner: this.currentOwnerName };
      return Types.Any;
    }
    const en = this.enums.get(enumName)!;
    const variant = en.variants.get(prop);
    if (variant) {
      if (variant.hasFields) {
        throw new TypeCheckError(
          `Variant '${enumName}.${prop}' requires field values: '${enumName}.${prop} { ... }'.`,
          expr.name
        );
      }
      this.recordHover(expr.name, "field", `${en.name}.${prop}`, variant.doc);
      return { kind: "Enum", name: enumName };
    }
    const field = en.staticFields.get(prop);
    if (field) {
      this.assertMemberAccessible(field.getVisibility, en.name, "field", prop, expr.name);
      this.recordHover(expr.name, "field", `${this.visPrefix(field.getVisibility)}static ${field.isConst ? "const" : "let"} ${en.name}.${prop}: ${typeToString(field.type)}`, field.doc);
      return field.type;
    }
    const methods = en.staticMethods.get(prop) ?? [];
    if (methods.length > 0) {
      const chosen = this.resolveContextualOverload(methods, expected, `${en.name}.${prop}`, expr.name);
      this.assertMemberAccessible(chosen.visibility, en.name, "method", prop, expr.name);
      if (chosen.returnType === undefined) {
        throw new TypeCheckError(`Method '${prop}' is referenced before its return type is inferred; add an explicit return type.`, expr.name);
      }
      if (!chosen.hasParens && chosen.throwsType) this.recordThrownError(chosen.throwsType, expr.name);
      this.resolvedNames.set(expr, chosen.mangledName);
      return chosen.hasParens
        ? { kind: "Function", params: chosen.params, ...(chosen.inoutParams ? { inoutParams: chosen.inoutParams } : {}), returnType: chosen.returnType, throwsType: chosen.throwsType, hasParens: true }
        : chosen.returnType;
    }
    throw new TypeCheckError(`Enum '${enumName}' has no variant or static member '${prop}'.`, expr.name);
  }

  private resolveEnumStaticMethodCall(
    enumName: string,
    expr: Extract<Expr, { kind: "FunctionCall" }>
  ): Type {
    const member = expr.object as Extract<Expr, { kind: "MemberAccess" }>;
    const prop = member.name.lexeme;
    const en = this.enums.get(enumName)!;
    const methods = (en.staticMethods.get(prop) ?? []).filter((m) => m.hasParens);
    if (methods.length > 0) {
      const chosen = this.resolveOverload(methods, expr.args, `${enumName}.${prop}`, expr.token);
      this.assertMemberAccessible(chosen.visibility, en.name, "method", prop, member.name);
      if (chosen.returnType === undefined) {
        throw new TypeCheckError(`Method '${prop}' is referenced before its return type is inferred; add an explicit return type.`, member.name);
      }
      if (chosen.throwsType) this.recordThrownError(chosen.throwsType, expr.token);
      this.resolvedNames.set(member, chosen.mangledName);
      this.recordHover(member.name, "method", this.formatOverloadSig(`${enumName}.${prop}`, chosen, "static func "), chosen.doc);
      return chosen.returnType;
    }
    const callee = this.resolveEnumStaticOrVariant(enumName, member);
    if (callee.kind !== "Function") {
      throw new TypeCheckError(`Cannot call value of non-function type '${typeToString(callee)}'.`, expr.token);
    }
    if (callee.throwsType) this.recordThrownError(callee.throwsType, expr.token);
    this.checkCallArgs(expr.args, callee.params, `${enumName}.${prop}`, expr.token, callee.inoutParams);
    return callee.returnType;
  }

  private resolveStaticMember(
    structName: string,
    expr: Extract<Expr, { kind: "MemberAccess" }>,
    expected?: Type
  ): Type {
    const prop = expr.name.lexeme;
    if (this.completionProbe && prop === this.completionProbe) {
      this.probeResult = { kind: "static", structName, currentStruct: this.currentStruct?.name };
      return Types.Any;
    }
    const st = this.structs.get(structName)!;
    const field = st.staticFields.get(prop);
    if (field) {
      this.assertMemberAccessible(field.getVisibility, st.name, "field", prop, expr.name);
      this.recordHover(expr.name, "field", `${this.visPrefix(field.getVisibility)}static ${field.isConst ? "const" : "let"} ${st.name}.${prop}: ${typeToString(field.type)}`, field.doc);
      return field.type;
    }
    const methods = st.staticMethods.get(prop) ?? [];
    if (methods.length > 0) {
      const chosen = this.resolveContextualOverload(methods, expected, `${st.name}.${prop}`, expr.name);
      this.assertMemberAccessible(chosen.visibility, st.name, "method", prop, expr.name);
      if (chosen.returnType === undefined) {
        throw new TypeCheckError(`Method '${prop}' is referenced before its return type is inferred; add an explicit return type.`, expr.name);
      }
      if (!chosen.hasParens && chosen.throwsType) this.recordThrownError(chosen.throwsType, expr.name);
      this.resolvedNames.set(expr, chosen.mangledName);
      return chosen.hasParens
        ? { kind: "Function", params: chosen.params, ...(chosen.inoutParams ? { inoutParams: chosen.inoutParams } : {}), returnType: chosen.returnType, throwsType: chosen.throwsType, hasParens: true }
        : chosen.returnType;
    }
    throw new TypeCheckError(`Struct '${structName}' has no static field or method '${prop}'.`, expr.name);
  }

  private resolveStaticMethodCall(
    structName: string,
    expr: Extract<Expr, { kind: "FunctionCall" }>
  ): Type {
    const member = expr.object as Extract<Expr, { kind: "MemberAccess" }>;
    const prop = member.name.lexeme;
    const st = this.structs.get(structName)!;
    const methods = (st.staticMethods.get(prop) ?? []).filter((m) => m.hasParens);
    if (methods.length > 0) {
      const chosen = this.resolveOverload(methods, expr.args, `${structName}.${prop}`, expr.token);
      this.assertMemberAccessible(chosen.visibility, st.name, "method", prop, member.name);
      if (chosen.returnType === undefined) {
        throw new TypeCheckError(`Method '${prop}' is referenced before its return type is inferred; add an explicit return type.`, member.name);
      }
      if (chosen.throwsType) this.recordThrownError(chosen.throwsType, expr.token);
      this.resolvedNames.set(member, chosen.mangledName);
      this.recordHover(member.name, "method", this.formatOverloadSig(`${structName}.${prop}`, chosen, "static func "), chosen.doc);
      return chosen.returnType;
    }
    const callee = this.resolveStaticMember(structName, member);
    if (callee.kind !== "Function") {
      throw new TypeCheckError(`Cannot call value of non-function type '${typeToString(callee)}'.`, expr.token);
    }
    if (callee.throwsType) this.recordThrownError(callee.throwsType, expr.token);
    this.checkCallArgs(expr.args, callee.params, `${structName}.${prop}`, expr.token, callee.inoutParams);
    return callee.returnType;
  }

  private resolveMemberOnType(
    objType: Type,
    expr: Extract<Expr, { kind: "MemberAccess" }>,
    expected?: Type
  ): Type {
    const prop = expr.name.lexeme;
    if (this.completionProbe && prop === this.completionProbe) {
      this.probeResult = { kind: "member", objType, currentStruct: this.currentOwnerName };
      return Types.Any;
    }

    if (objType.kind === "Struct") {
      const st = this.structs.get(objType.name)!;
      const field = st.fields.get(prop);
      if (field) {
        this.assertMemberAccessible(field.getVisibility, st.name, "field", prop, expr.name);
        this.recordHover(
          expr.name,
          "field",
          `${this.visPrefix(field.getVisibility)}${field.isConst ? "const" : "let"} ${objType.name}.${prop}: ${typeToString(field.type)}`,
          field.doc
        );
        return field.type;
      }

      const methods = st.methods.get(prop) ?? [];
      if (methods.length > 0) {
        const chosen = this.resolveContextualOverload(methods, expected, `${objType.name}.${prop}`, expr.name);
        this.assertMemberAccessible(chosen.visibility, st.name, "method", prop, expr.name);
        if (chosen.isMutating) {
          if (chosen.hasParens) {
            throw new TypeCheckError(`Cannot capture mutating method '${prop}' as a function value.`, expr.name);
          }
          this.checkMutableTarget(expr.object, `call mutating method '${prop}' on`, expr.name);
        }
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
          ? { kind: "Function", params: chosen.params, ...(chosen.inoutParams ? { inoutParams: chosen.inoutParams } : {}), returnType: chosen.returnType, throwsType: chosen.throwsType, hasParens: true }
          : chosen.returnType;
      }

      const builtinOnStruct = lookupBuiltinMemberInfo(objType, prop);
      if (builtinOnStruct) {
        this.recordHover(
          expr.name,
          builtinOnStruct.type.kind === "Function" ? "method" : "property",
          `${typeToString(objType)}.${prop}: ${typeToString(builtinOnStruct.type)}`,
          builtinOnStruct.doc
        );
        return builtinOnStruct.type;
      }

      throw new TypeCheckError(`Struct '${objType.name}' has no field or method '${prop}'.`, expr.name);
    }

    if (objType.kind === "Trait") {
      const methods = this.lookupTraitMethods(objType.name, prop);
      if (methods.length > 0) {
        const chosen = this.resolveContextualOverload(methods, expected, `${objType.name}.${prop}`, expr.name);
        if (chosen.isMutating) {
          if (chosen.hasParens) {
            throw new TypeCheckError(`Cannot capture mutating method '${prop}' as a function value.`, expr.name);
          }
          this.checkMutableTarget(expr.object, `call mutating method '${prop}' on`, expr.name);
        }
        if (!chosen.hasParens && chosen.throwsType) {
          this.recordThrownError(chosen.throwsType, expr.name);
        }
        this.resolvedNames.set(expr, chosen.mangledName);
        this.recordHover(expr.name, "method", this.formatOverloadSig(`${objType.name}.${prop}`, chosen), chosen.doc);
        return chosen.hasParens
          ? { kind: "Function", params: chosen.params, ...(chosen.inoutParams ? { inoutParams: chosen.inoutParams } : {}), returnType: chosen.returnType!, throwsType: chosen.throwsType, hasParens: true }
          : chosen.returnType!;
      }

      const builtinOnTrait = lookupBuiltinMemberInfo(objType, prop);
      if (builtinOnTrait) {
        this.recordHover(
          expr.name,
          builtinOnTrait.type.kind === "Function" ? "method" : "property",
          `${typeToString(objType)}.${prop}: ${typeToString(builtinOnTrait.type)}`,
          builtinOnTrait.doc
        );
        return builtinOnTrait.type;
      }

      throw new TypeCheckError(`Trait '${objType.name}' has no method '${prop}'.`, expr.name);
    }

    if (objType.kind === "Enum") {
      const en = this.enums.get(objType.name)!;
      const methods = en.methods.get(prop) ?? [];
      if (methods.length > 0) {
        const chosen = this.resolveContextualOverload(methods, expected, `${objType.name}.${prop}`, expr.name);
        this.assertMemberAccessible(chosen.visibility, en.name, "method", prop, expr.name);
        if (chosen.returnType === undefined) {
          throw new TypeCheckError(
            `Method '${prop}' is referenced before its return type is inferred; add an explicit return type.`,
            expr.name
          );
        }
        if (!chosen.hasParens && chosen.throwsType) this.recordThrownError(chosen.throwsType, expr.name);
        this.resolvedNames.set(expr, chosen.mangledName);
        this.recordHover(expr.name, "method", this.formatOverloadSig(`${objType.name}.${prop}`, chosen), chosen.doc);
        return chosen.hasParens
          ? { kind: "Function", params: chosen.params, ...(chosen.inoutParams ? { inoutParams: chosen.inoutParams } : {}), returnType: chosen.returnType, throwsType: chosen.throwsType, hasParens: true }
          : chosen.returnType;
      }

      const builtinOnEnum = lookupBuiltinMemberInfo(objType, prop);
      if (builtinOnEnum) {
        this.recordHover(
          expr.name,
          builtinOnEnum.type.kind === "Function" ? "method" : "property",
          `${typeToString(objType)}.${prop}: ${typeToString(builtinOnEnum.type)}`,
          builtinOnEnum.doc
        );
        return builtinOnEnum.type;
      }

      throw new TypeCheckError(`Enum '${objType.name}' has no method '${prop}'.`, expr.name);
    }

    if (objType.kind === "Tuple" && /^\d+$/.test(prop)) {
      const idx = Number(prop);
      if (idx < 0 || idx >= objType.elements.length) {
        throw new TypeCheckError(
          `Tuple index '.${prop}' out of bounds for ${objType.elements.length}-element tuple '${typeToString(objType)}'.`,
          expr.name
        );
      }
      const elemType = objType.elements[idx];
      this.recordHover(expr.name, "field", `${typeToString(objType)}.${prop}: ${typeToString(elemType)}`);
      return elemType;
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
        (prop === "map" || prop === "flatMap" || prop === "reduce" || prop === "zip") &&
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

  public getTopLevelSymbols(): ReadonlyMap<string, SymbolEntry> {
    return new Map(this.scope.entries());
  }

  public getStructs(): ReadonlyMap<string, StructInfo> { return this.structs; }
  public getTraits(): ReadonlyMap<string, TraitInfo> { return this.traits; }
  public getEnums(): ReadonlyMap<string, EnumInfo> { return this.enums; }

  public getStructTraits(): Map<string, ReadonlySet<string>> {
    const out = new Map<string, ReadonlySet<string>>();
    for (const [name, st] of this.structs) out.set(name, st.traits);
    for (const [name, en] of this.enums) out.set(name, en.traits);
    return out;
  }

  public getStructFields(structName: string, fromStruct?: string): Map<string, FieldInfo> {
    const result = new Map<string, FieldInfo>();
    const st = this.structs.get(structName);
    if (!st) return result;
    for (const [name, info] of st.fields) {
      if (this.isMemberAccessible(info.getVisibility, st.name, fromStruct)) result.set(name, info);
    }
    return result;
  }

  public getStructMethods(structName: string, fromStruct?: string): Map<string, MethodInfo[]> {
    const result = new Map<string, MethodInfo[]>();
    const st = this.structs.get(structName);
    if (!st) return result;
    for (const [name, overloads] of st.methods) {
      const visible = overloads.filter((m) => this.isMemberAccessible(m.visibility, st.name, fromStruct));
      if (visible.length > 0) result.set(name, visible);
    }
    return result;
  }

  public getTraitMethods(traitName: string): Map<string, MethodInfo[]> {
    const result = new Map<string, MethodInfo[]>();
    const tr = this.traits.get(traitName);
    if (!tr) return result;
    for (const name of [traitName, ...tr.allParents]) {
      const info = this.traits.get(name);
      if (!info) continue;
      for (const [mName, overloads] of info.methods) {
        const list = result.get(mName) ?? [];
        for (const m of overloads) {
          if (!list.some((e) => paramsEqual(e.params, m.params, e.inoutParams, m.inoutParams))) list.push(m);
        }
        result.set(mName, list);
      }
    }
    return result;
  }

  public getEnumMethods(enumName: string, fromOwner?: string): Map<string, MethodInfo[]> {
    const result = new Map<string, MethodInfo[]>();
    const en = this.enums.get(enumName);
    if (!en) return result;
    for (const [name, overloads] of en.methods) {
      const visible = overloads.filter((m) => this.isMemberAccessible(m.visibility, en.name, fromOwner));
      if (visible.length > 0) result.set(name, visible);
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
    const params = ov.hasParens
      ? `(${ov.params
        .map((p, i) => (ov.inoutParams?.[i] ? `inout ${typeToString(p)}` : typeToString(p)))
        .join(", ")})`
      : "";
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
      if (!isThrowsCompatible(errType, fn.declaredThrows, this.conformsTo)) {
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

  private validateOperatorDecl(
    ownerName: string,
    opToken: Token,
    params: readonly Type[],
    inoutParams: readonly boolean[] | undefined
  ): void {
    const op = opToken.lexeme;
    if (inoutParams?.some(Boolean)) {
      throw new TypeCheckError(`Operator '${op}' cannot have 'inout' parameters.`, opToken);
    }
    const validArity =
      op === "+" || op === "-"
        ? params.length === 1 || params.length === 2
        : op === "!" || op === "~"
          ? params.length === 1
          : op === "~="
            ? params.length === 2 || params.length === 3
            : params.length === 2;
    if (!validArity) {
      throw new TypeCheckError(
        `Operator '${op}' cannot be declared with ${params.length} parameter(s).`,
        opToken
      );
    }
    const involvesOwner = params.some(
      (p) => (p.kind === "Struct" || p.kind === "Enum") && p.name === ownerName
    );
    if (!involvesOwner) {
      throw new TypeCheckError(
        `Operator '${op}' on '${ownerName}' must have at least one parameter of type '${ownerName}'.`,
        opToken
      );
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
    const st = this.currentStruct!;
    const prop = propToken.lexeme;

    const ownField = st.fields.get(prop);
    if (ownField) {
      if (ownField.declOrder >= this.initializingFieldOrder!) {
        throw new TypeCheckError(
          `Field '${prop}' cannot be accessed before it is initialized.`,
          propToken
        );
      }
      if (!ownField.hasDefault && ownField.type.kind !== "Optional") {
        throw new TypeCheckError(
          `Uninitialized field '${prop}' cannot be read in another field initializer; move this logic into 'init()'.`,
          propToken
        );
      }
      return ownField;
    }

    if ((st.methods.get(prop)?.length ?? 0) > 0) {
      throw new TypeCheckError(
        `Cannot call method '${prop}' on 'this' inside a field initializer; move this logic into 'init()'.`,
        propToken
      );
    }

    throw new TypeCheckError(`Struct '${st.name}' has no field '${prop}'.`, propToken);
  }

  private checkMutableTarget(expr: Expr, action: string, token: Token): void {
    switch (expr.kind) {
      case "Grouping":
        this.checkMutableTarget(expr.expr, action, token);
        return;

      case "ThisExpr": {
        if (!this.inMutatingMethod && this.currentMethodName !== "init" && this.initializingFieldOrder === undefined) {
          throw new TypeCheckError(
            `Cannot ${action} 'this' inside a non-mutating method; mark the method 'mutating func'.`,
            token
          );
        }
        return;
      }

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
        if (
          expr.object.kind === "Identifier" &&
          !this.scope.lookup(expr.object.name) &&
          (this.structs.has(expr.object.name) || this.enums.has(expr.object.name))
        ) {
          const owner = this.structs.get(expr.object.name) ?? this.enums.get(expr.object.name)!;
          const field = owner.staticFields.get(expr.name.lexeme);
          if (field) {
            this.assertMemberAccessible(field.setVisibility, owner.name, "field", expr.name.lexeme, token, "modify");
            if (field.isConst) {
              throw new TypeCheckError(
                `Cannot ${action} immutable static constant '${owner.name}.${expr.name.lexeme}'.`,
                token
              );
            }
            return;
          }
        }
        const objType = this.exprTypes.get(expr.object);
        if (objType?.kind === "Struct") {
          const st = this.structs.get(objType.name);
          const field = st?.fields.get(expr.name.lexeme);
          if (field) {
            this.assertMemberAccessible(field.setVisibility, objType.name, "field", expr.name.lexeme, token, "modify");
            if (field.isConst) {
              throw new TypeCheckError(
                `Cannot ${action} immutable constant field '${objType.name}.${expr.name.lexeme}'.`,
                token
              );
            }
            this.checkMutableTarget(expr.object, action, token);
            return;
          }
        }
        if (objType?.kind === "Tuple" && /^\d+$/.test(expr.name.lexeme)) {
          const idx = Number(expr.name.lexeme);
          if (idx >= 0 && idx < objType.elements.length) {
            this.checkMutableTarget(expr.object, action, token);
            return;
          }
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
