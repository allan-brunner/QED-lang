import { tokenize } from "./lexer.js";
import { Parser } from "./parser.js";
import { TypeChecker, ModuleLoader, ResolvedOperator } from "./typechecker.js";
import { Diagnostic, QEDError } from "./diagnostics.js";
import { Token } from "./token.js";
import { Expr, Stmt } from "./ast.js";
import { NumericPrimitiveName, Type } from "./types.js";

export interface AnalyzeOptions {
  readonly file?: string;
  readonly moduleLoader?: ModuleLoader;
}

export interface AnalysisResult {
  readonly ok: boolean;
  readonly tokens: readonly Token[];
  readonly ast: readonly Stmt[];
  readonly exprTypes: ReadonlyMap<Expr, Type>;
  readonly resolvedNames: ReadonlyMap<Stmt | Expr, string>;
  readonly resolvedOperators: ReadonlyMap<Expr, ResolvedOperator>;
  readonly coercions: ReadonlyMap<Expr, NumericPrimitiveName>;
  readonly structTraits: ReadonlyMap<string, ReadonlySet<string>>;
  readonly diagnostics: readonly Diagnostic[];
  readonly modules: ReadonlyMap<string, readonly Stmt[]>;
}

export function analyze(source: string, options: AnalyzeOptions = {}): AnalysisResult {
  const diagnostics: Diagnostic[] = [];
  let tokens: Token[] = [];

  try {
    tokens = tokenize(source);
  } catch (err) {
    if (err instanceof QEDError) {
      diagnostics.push(err.toDiagnostic(options.file));
      return { ok: false, tokens, ast: [], exprTypes: new Map(), resolvedNames: new Map(), resolvedOperators: new Map(), diagnostics, modules: new Map(), coercions: new Map(), structTraits: new Map() };
    }
    throw err;
  }

  const tagFile = (d: Diagnostic): Diagnostic =>
    d.file === undefined && options.file !== undefined
      ? { ...d, file: options.file }
      : d;

  const parsed = new Parser(tokens).parseProgram();
  for (const d of parsed.diagnostics) {
    diagnostics.push(tagFile(d));
  }

  const checker = new TypeChecker({ moduleLoader: options.moduleLoader });
  const typeDiags = checker.checkProgram(parsed.stmts);
  for (const d of typeDiags) {
    diagnostics.push(tagFile(d));
  }

  return {
    ok: !diagnostics.some((d) => d.severity === "error"),
    tokens,
    ast: parsed.stmts,
    exprTypes: checker.exprTypes,
    resolvedNames: checker.resolvedNames,
    resolvedOperators: checker.resolvedOperators,
    diagnostics,
    modules: checker.loadedModules,
    coercions: checker.coercions,
    structTraits: checker.getStructTraits()
  };
}
