import { Token } from "./token.js";

export type TypeNode =
  | { readonly kind: "NamedType"; readonly name: Token; readonly typeParams?: readonly TypeNode[]; readonly optional: boolean }
  | { readonly kind: "FuncType"; readonly params: readonly TypeNode[]; readonly inoutParams?: readonly boolean[]; readonly returnType: TypeNode; readonly throwsType?: TypeNode; readonly optional: boolean }
  | {
    readonly kind: "TupleType";
    readonly elements: readonly TypeNode[];
    readonly optional: boolean;
  };

export interface FuncParam {
  readonly name: Token;
  readonly typeAnnotation?: TypeNode;
  readonly isInout?: boolean;
}

export interface CatchArm {
  readonly binding?: Token;
  readonly errorType?: TypeNode;
  readonly body: Expr;
  readonly token: Token;
}

export interface FieldPattern {
  readonly field: Token;
  readonly pattern: Pattern;
}

export type Pattern =
  | { readonly kind: "WildcardPat"; readonly token: Token }
  | { readonly kind: "LiteralPat"; readonly expr: Expr; readonly token: Token }
  | { readonly kind: "BindingPat"; readonly name: Token; readonly token: Token }
  | {
    readonly kind: "TypedPat";
    readonly binding?: Token;
    readonly typeAnnotation: TypeNode;
    readonly token: Token;
  }
  | { readonly kind: "SomePat"; readonly inner: Pattern; readonly token: Token }
  | {
    readonly kind: "StructPat";
    readonly typeName: Token;
    readonly fields: readonly FieldPattern[];
    readonly token: Token;
  }
  | {
    readonly kind: "EnumPat";
    readonly enumName: Token;
    readonly variant: Token;
    readonly fields: readonly FieldPattern[];
    readonly hasBraces: boolean;
    readonly token: Token;
  }
  | {
    readonly kind: "OrPat";
    readonly patterns: readonly Pattern[];
    readonly token: Token;
  }
  | { readonly kind: "TuplePat"; readonly elements: readonly Pattern[]; readonly token: Token };

export interface MatchArm {
  readonly pattern: Pattern;
  readonly guard?: Expr;
  readonly success: Expr;
}

export interface TraitMethodSig {
  readonly docComment?: string;
  readonly identifier: Token;
  readonly hasParens: boolean;
  readonly isMutating: boolean;
  readonly params: readonly FuncParam[];
  readonly returnType?: TypeNode;
  readonly throwsType?: TypeNode;
}

export interface EnumVariantField {
  readonly name: Token;
  readonly typeAnnotation: TypeNode;
}

export interface EnumVariantDecl {
  readonly docComment?: string;
  readonly name: Token;
  readonly fields: readonly EnumVariantField[];
  readonly hasFields: boolean;
}

export type AssignTarget = Extract<Expr, { kind: "Identifier" | "MemberAccess" | "Index" }>;
export type DestructTarget =
  | { readonly kind: "DestructIdent"; readonly name: Token }
  | { readonly kind: "DestructWildcard"; readonly token: Token }
  | {
    readonly kind: "DestructTuple";
    readonly elements: readonly DestructTarget[];
    readonly token: Token;
  };
export type Visibility = "public" | "private";

export type Stmt =
  | { readonly kind: "ImportDecl"; readonly path: Token }
  | {
    readonly kind: "StructDecl";
    readonly docComment?: string;
    readonly identifier: Token;
    readonly traits: readonly Token[];
    readonly members: readonly Stmt[];
  }
  | {
    readonly kind: "TraitDecl";
    readonly docComment?: string;
    readonly identifier: Token;
    readonly parents: readonly Token[];
    readonly methods: readonly TraitMethodSig[];
  }
  | {
    readonly kind: "EnumDecl";
    readonly docComment?: string;
    readonly identifier: Token;
    readonly traits: readonly Token[];
    readonly variants: readonly EnumVariantDecl[];
    readonly members: readonly Stmt[];
  }
  | {
    readonly kind: "FuncDecl";
    readonly docComment?: string;
    readonly visibility?: Visibility;
    readonly isStatic?: boolean;
    readonly isMutating?: boolean;
    readonly isOperator?: boolean;
    readonly identifier: Token;
    readonly hasParens: boolean;
    readonly params: readonly FuncParam[];
    readonly returnType?: TypeNode;
    readonly throwsType?: TypeNode;
    readonly body: Expr;
  }
  | {
    readonly kind: "DestructDecl";
    readonly isConst: boolean;
    readonly target: DestructTarget;
    readonly typeAnnotation?: TypeNode;
    readonly initializer: Expr;
    readonly token: Token;
  }
  | { readonly kind: "ThrowStmt"; readonly value: Expr; readonly token: Token }
  | { readonly kind: "ContinueStmt"; readonly token: Token }
  | { readonly kind: "BreakStmt"; readonly returned?: Expr; readonly token: Token }
  | { readonly kind: "ReturnStmt"; readonly returned?: Expr; readonly token: Token }
  | {
    readonly kind: "VarDecl";
    readonly docComment?: string;
    readonly visibility?: Visibility;
    readonly setVisibility?: Visibility;
    readonly isStatic?: boolean;
    readonly isConst: boolean;
    readonly name: Token;
    readonly typeAnnotation?: TypeNode;
    readonly initializer?: Expr;
  }
  | { readonly kind: "ExprStmt"; readonly expr: Expr; readonly hasSemicolon: boolean }
  ;

export type Expr =
  // Primary expressions
  | { readonly kind: "IntLit"; readonly value: bigint; readonly token: Token }
  | { readonly kind: "FloatLit"; readonly value: number; readonly token: Token }
  | { readonly kind: "ComplexLit"; readonly real: number; readonly imaginary: number; readonly token: Token }
  | { readonly kind: "StringLit"; readonly value: string; readonly token: Token }
  | { readonly kind: "StringInterp"; readonly parts: readonly Expr[]; readonly token: Token }
  | { readonly kind: "BooleanLit"; readonly value: boolean; readonly token: Token }
  | { readonly kind: "NoneLit"; readonly token: Token }
  | { readonly kind: "Identifier"; readonly name: string; readonly token: Token }
  | { readonly kind: "Wildcard"; readonly token: Token }
  | { readonly kind: "ThisExpr"; readonly token: Token }
  | { readonly kind: "Grouping"; readonly expr: Expr }
  | { readonly kind: "TupleLit"; readonly elements: readonly Expr[]; readonly token: Token }
  | { readonly kind: "ListLit"; readonly elements: readonly Expr[]; readonly token: Token }
  | { readonly kind: "ListDynamicLit"; readonly start: Expr; readonly end: Expr; readonly inclusive: boolean; readonly step?: Expr; readonly token: Token }
  | { readonly kind: "VectorLit"; readonly elements: readonly Expr[]; readonly token: Token }
  | { readonly kind: "MatrixLit"; readonly cells: readonly Expr[]; readonly nbRows: number; readonly nbCols: number; readonly token: Token; }
  | { readonly kind: "SetLit"; readonly elements: readonly Expr[]; readonly token: Token }
  | { readonly kind: "MapLit"; readonly entries: readonly { readonly key: Expr; readonly value: Expr }[]; readonly token: Token; }

  // Postfix expressions
  | { readonly kind: "PostfixUnary"; readonly operator: Token; readonly operand: Expr }
  | { readonly kind: "MemberAccess"; readonly object: Expr; readonly name: Token; readonly optional?: boolean }
  | { readonly kind: "FunctionCall"; readonly object: Expr; readonly args: readonly Expr[]; readonly token: Token }
  | { readonly kind: "Slicing"; readonly object: Expr; readonly start?: Expr; readonly end?: Expr; readonly token: Token; readonly optional?: boolean }
  | { readonly kind: "Index"; readonly object: Expr; readonly indexes: readonly Expr[]; readonly token: Token; readonly optional?: boolean }
  | { readonly kind: "NullCoalesce"; readonly left: Expr; readonly right: Expr; readonly token: Token }

  // Operator expressions
  | { readonly kind: "Unary"; readonly operator: Token; readonly operand: Expr }
  | { readonly kind: "Binary"; readonly left: Expr; readonly operator: Token; readonly right: Expr }
  | { readonly kind: "ApproxEqual"; readonly left: Expr; readonly operator: Token; readonly right: Expr; readonly withinToken: Token; readonly tolerance: Expr }
  | {
    readonly kind: "CompoundAssign";
    readonly target: AssignTarget;
    readonly operator: Token;
    readonly value: Expr;
    readonly token: Token;
  }
  | {
    readonly kind: "Update";
    readonly operator: Token;
    readonly target: AssignTarget;
    readonly prefix: boolean;
  }
  | {
    readonly kind: "WithExpr";
    readonly target: Expr;
    readonly updates: readonly { readonly name: Token; readonly value: Expr }[];
    readonly token: Token;
  }
  | {
    readonly kind: "EnumInit";
    readonly enumName: Token;
    readonly variant: Token;
    readonly fields: readonly { readonly name: Token; readonly value: Expr }[];
    readonly token: Token;
  }

  // Control flow & block expressions
  | { readonly kind: "Block"; readonly statements: readonly Stmt[]; readonly returnExpr?: Expr; readonly unreachable?: readonly Stmt[]; readonly token: Token }
  | { readonly kind: "If"; readonly condition: Expr; readonly success: Expr; readonly fail?: Expr; readonly token: Token }
  | { readonly kind: "While"; readonly condition: Expr; readonly block: Expr; readonly token: Token }
  | { readonly kind: "For"; readonly identifier: Token; readonly destruct?: DestructTarget; readonly expr: Expr; readonly block: Expr; readonly token: Token }
  | {
    readonly kind: "Match";
    readonly expr: Expr;
    readonly arms: readonly MatchArm[];
    readonly token: Token;
  }
  | { readonly kind: "Try"; readonly body: Expr; readonly catches: readonly CatchArm[]; readonly finallyBlock?: Expr; readonly token: Token }
  | {
    readonly kind: "Lambda";
    readonly params: readonly FuncParam[];
    readonly returnType?: TypeNode;
    readonly throwsType?: TypeNode;
    readonly body: Expr;
    readonly token: Token;
  }
  | { readonly kind: "InoutArg"; readonly target: AssignTarget; readonly token: Token }

  // Assign expression
  | { readonly kind: "Assign"; readonly target: Expr; readonly value: Expr; readonly token: Token }
  ;
