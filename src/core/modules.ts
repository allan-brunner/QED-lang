import { QEDError } from "./diagnostics.js";
import { tokenize } from "./lexer.js";
import { Parser } from "./parser.js";
import { ModuleLoader } from "./typechecker/model.js";

export function createModuleLoader(
  read: (file: string) => string | undefined
): ModuleLoader {
  return (importPath: string) => {
    const candidates = importPath.endsWith(".qed")
      ? [importPath]
      : [importPath, `${importPath}.qed`];

    for (const file of candidates) {
      const src = read(file);
      if (src === undefined) continue;
      try {
        const parsed = new Parser(tokenize(src)).parseProgram();
        return { ...parsed, file };
      } catch (err) {
        if (err instanceof QEDError) {
          return { stmts: [], diagnostics: [err.toDiagnostic(file)], file };
        }
        throw err;
      }
    }
    return undefined;
  };
}
