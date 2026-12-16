import {
  BUILTIN_MODULE_DOCS,
  BUILTIN_TYPE_DOCS,
} from "./builtins.js";
import { filterAndSort, buildMemberItems, buildStaticMemberItems, buildTypeItems, buildEnumMemberItems, buildIdentifierItems, buildPatternItems, buildStructFieldItems, buildVariantFieldItems } from "./intellisense/builders.js";
import { IntelliSenseOptions, HoverResult, CompletionResult, CompletionItem } from "./intellisense/docs.js";
import { buildProbeCandidates, PROBE_IDENT, scanCursorContext } from "./intellisense/probe.js";
import { tokenizeTolerant } from "./lexer.js";
import { Parser } from "./parser.js";
import { SymbolEntry } from "./scope.js";
import {
  CompletionProbe,
  TypeChecker,
  HoverEntry,
} from "./typechecker.js";

function isInsideCommentOrString(beforeCursor: string): boolean {
  let inString = false;
  for (let i = 0; i < beforeCursor.length; i++) {
    const ch = beforeCursor[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "/" && beforeCursor[i + 1] === "/") {
      return true;
    }
  }
  return inString;
}

function runChecker(
  source: string,
  options: IntelliSenseOptions,
  extra: { collectIntelliSense?: boolean; completionProbe?: string }
): TypeChecker | undefined {
  let tokens = tokenizeTolerant(source).tokens;
  const parsed = new Parser(tokens).parseProgram();
  const checker = new TypeChecker({
    moduleLoader: options.moduleLoader,
    collectIntelliSense: extra.collectIntelliSense,
    completionProbe: extra.completionProbe,
    file: options.file,
  });
  checker.checkProgram(parsed.stmts);
  return checker;
}

export function findHover(
  entries: readonly HoverEntry[],
  line: number,
  col: number
): HoverResult | null {
  let best: HoverEntry | null = null;
  for (const entry of entries) {
    if (
      entry.line === line &&
      col >= entry.column &&
      col < entry.column + entry.length &&
      (!best || entry.length < best.length)
    ) {
      best = entry;
    }
  }
  return best;
}

export function getHover(
  source: string,
  line: number,
  col: number,
  options: IntelliSenseOptions = {}
): HoverResult | null {
  const checker = runChecker(source, options, { collectIntelliSense: true });
  if (!checker) return null;
  return findHover(checker.hoverEntries, line, col);
}

export function getCompletions(
  source: string,
  line: number,
  col: number,
  options: IntelliSenseOptions = {}
): CompletionResult {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const lineIdx = Math.max(0, Math.min(lines.length - 1, line - 1));
  const currentLine = lines[lineIdx] ?? "";
  const safeCol = Math.max(1, Math.min(currentLine.length + 1, col));
  const beforeCursor = currentLine.slice(0, safeCol - 1);
  const afterCursor = currentLine.slice(safeCol - 1);

  const importMatch = beforeCursor.match(/^\s*import\s+"([^"]*)$/);
  if (importMatch) {
    const prefix = importMatch[1];
    const replaceStartCol = safeCol - prefix.length;
    const items: CompletionItem[] = [];

    for (const [mod, doc] of BUILTIN_MODULE_DOCS) {
      items.push({
        label: mod,
        kind: "module",
        detail: "built-in module",
        doc,
        insertText: mod,
        sortPriority: 0,
      });
    }

    for (const file of options.availableFiles ?? []) {
      if (file === options.file || !file.endsWith(".qed")) continue;
      const modName = file.slice(0, -4);
      items.push({
        label: modName,
        kind: "module",
        detail: file,
        doc: `Local QED module from tab \`${file}\`.`,
        insertText: modName,
        sortPriority: 1,
      });
    }

    return {
      items: filterAndSort(items, prefix),
      replaceStartCol,
      replaceEndCol: safeCol,
      triggerKind: "import",
    };
  }

  const cursorCtx = scanCursorContext(lines, lineIdx, safeCol - 1);
  if (cursorCtx.blocked) {
    return { items: [], replaceStartCol: safeCol, replaceEndCol: safeCol, triggerKind: "identifier" };
  }

  const identMatch = beforeCursor.match(/[a-zA-Z_\u0370-\u03FF][a-zA-Z0-9_\u0370-\u03FF]*$/);
  const prefix = identMatch ? identMatch[0] : "";
  const replaceStartCol = safeCol - prefix.length;
  const beforePrefix = beforeCursor.slice(0, beforeCursor.length - prefix.length);

  // Run probe candidates through the real TypeChecker
  const candidates = buildProbeCandidates(lines, lineIdx, beforePrefix, afterCursor, cursorCtx.inInterpolation);
  let checker: TypeChecker | undefined;
  let probe: CompletionProbe | undefined;

  for (const candidate of candidates) {
    const res = runChecker(candidate, options, { completionProbe: PROBE_IDENT });
    if (res?.probeResult) {
      checker = res;
      probe = res.probeResult;
      break;
    }
  }

  if (checker && probe) {
    switch (probe.kind) {
      case "member":
        return {
          items: filterAndSort(buildMemberItems(probe.objType, checker, probe.currentStruct), prefix),
          replaceStartCol,
          replaceEndCol: safeCol,
          triggerKind: "member",
        };

      case "static":
        return {
          items: filterAndSort(buildStaticMemberItems(probe.structName, checker, probe.currentStruct), prefix),
          replaceStartCol,
          replaceEndCol: safeCol,
          triggerKind: "member",
        };

      case "type":
        return {
          items: filterAndSort(buildTypeItems(checker, probe.allowVoid), prefix),
          replaceStartCol,
          replaceEndCol: safeCol,
          triggerKind: "type",
        };

      case "enumMember":
        return {
          items: filterAndSort(buildEnumMemberItems(probe.enumName, checker, probe.currentOwner), prefix),
          replaceStartCol,
          replaceEndCol: safeCol,
          triggerKind: "member",
        };

      case "identifier":
        return {
          items: filterAndSort(
            buildIdentifierItems(probe.symbols, checker, {
              inStruct: probe.inStruct,
              inMethod: probe.inMethod,
            }),
            prefix
          ),
          replaceStartCol,
          replaceEndCol: safeCol,
          triggerKind: "identifier",
        };

      case "pattern":
        return {
          items: filterAndSort(buildPatternItems(probe.subjectType, checker), prefix),
          replaceStartCol,
          replaceEndCol: safeCol,
          triggerKind: "identifier",
        };

      case "variantFields":
        return {
          items: filterAndSort(
            buildVariantFieldItems(probe.enumName, probe.variantName, probe.provided, checker),
            prefix
          ),
          replaceStartCol,
          replaceEndCol: safeCol,
          triggerKind: "member",
        };

      case "structFields":
        return {
          items: filterAndSort(
            buildStructFieldItems(probe.structName, probe.provided, probe.writeOnly, checker, probe.currentOwner),
            prefix
          ),
          replaceStartCol,
          replaceEndCol: safeCol,
          triggerKind: "member",
        };
    }
  }

  const fallbackChecker = runChecker(source, options, {});
  const fallbackSymbols = fallbackChecker?.getTopLevelSymbols() ?? new Map<string, SymbolEntry>();
  const trimmedBefore = beforePrefix.trimEnd();

  if (trimmedBefore.endsWith(":") || trimmedBefore.endsWith("->")) {
    const items = fallbackChecker
      ? buildTypeItems(fallbackChecker, /^\s*(?:(?:public|private|static|mutating)\s+)*func\b/.test(beforePrefix))
      : [...BUILTIN_TYPE_DOCS.entries()].map(([name, doc]) => ({
        label: name,
        kind: "type" as const,
        detail: "built-in type",
        doc,
        insertText: name,
        sortPriority: 1,
      }));
    return {
      items: filterAndSort(items, prefix),
      replaceStartCol,
      replaceEndCol: safeCol,
      triggerKind: "type",
    };
  }

  return {
    items: filterAndSort(
      buildIdentifierItems(fallbackSymbols, fallbackChecker ?? new TypeChecker(), {
        inStruct: false,
        inMethod: false,
      }),
      prefix
    ),
    replaceStartCol,
    replaceEndCol: safeCol,
    triggerKind: "identifier",
  };
}
