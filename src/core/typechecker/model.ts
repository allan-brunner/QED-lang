import { Stmt, Expr, Visibility } from "../ast.js";
import { Diagnostic } from "../diagnostics.js";
import { SymbolEntry, FuncOverload, Scope } from "../scope.js";
import { Token, TokenType } from "../token.js";
import { mangleFuncName, NumericPrimitiveName, Type, Types } from "../types.js";

export type ModuleLoader = (importPath: string) => {
    readonly stmts: readonly Stmt[];
    readonly diagnostics: readonly Diagnostic[]
} | undefined;

export interface ResolvedOperator {
    readonly ownerName: string;
    readonly mangledName: string;
    readonly negate?: boolean;
}

export interface ModuleExports {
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


export interface LoopContext {
    readonly expectedValue?: Type;
    readonly breaks: Array<{ readonly expr: Expr; readonly type: Type }>;
    readonly finallyDepth: number;
    hasBareBreak: boolean;
}

export interface FuncContext {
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

export interface InitTracker {
    readonly scope: Scope;
    currentIndex: number;
    readonly varIndex: Map<string, number>;
    readonly varNameByIndex: Map<number, string>;
    readonly captures: Map<string, Set<number>>;
    readonly deps: Map<string, Set<string>>;
    readonly refSites: Array<{ readonly name: string; readonly display: string; readonly index: number; readonly token: Token }>;
}

export type CompletionProbe =
    | { readonly kind: "member"; readonly objType: Type; readonly currentStruct?: string }
    | { readonly kind: "static"; readonly structName: string; readonly currentStruct?: string }
    | { readonly kind: "type"; readonly allowVoid: boolean }
    | { readonly kind: "enumMember"; readonly enumName: string; readonly currentOwner?: string }
    | { readonly kind: "pattern"; readonly subjectType: Type; readonly currentOwner?: string }
    | {
        readonly kind: "variantFields";
        readonly enumName: string;
        readonly variantName: string;
        readonly provided: ReadonlySet<string>;
    }
    | {
        readonly kind: "structFields";
        readonly structName: string;
        readonly provided: ReadonlySet<string>;
        readonly writeOnly: boolean;
        readonly currentOwner?: string;
    }
    | {
        readonly kind: "identifier";
        readonly symbols: ReadonlyMap<string, SymbolEntry>;
        readonly inStruct: boolean;
        readonly inMethod: boolean;
        readonly ownerKind?: "struct" | "enum";
    };

export const SYNTH_TOKEN: Token = {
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

export const BUILTIN_ERRORS = makeBuiltinErrors();