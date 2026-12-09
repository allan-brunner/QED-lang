import {
  BUILTIN_MODULE_DOCS,
  BUILTIN_TYPE_DOCS,
  COLLECTION_CONSTRUCTOR_DOCS,
  getBuiltinMembers,
} from "./builtins.js";
import { tokenize } from "./lexer.js";
import { Parser } from "./parser.js";
import { FuncOverload, SymbolEntry } from "./scope.js";
import {
  CompletionProbe,
  HoverEntry,
  ModuleLoader,
  SymbolKind,
  TypeChecker,
} from "./typechecker.js";
import { Type, typeToString } from "./types.js";

const PROBE_IDENT = "__qed_complete__";

const KEYWORD_DOCS: ReadonlyArray<readonly [string, string]> = [
  ["let", "Declares a mutable variable or struct field."],
  ["const", "Declares an immutable constant or struct field."],
  ["func", "Declares a function or struct method."],
  ["inout", "Marks a mutable copy-in/copy-out parameter and call-site argument."],
  ["struct", "Declares a value-semantic struct type."],
  ["trait", "Declares an interface/trait contract implemented by structs."],
  ["enum", "Declares a closed tagged union type with unit and named-field variants."],
  ["mutating", "Marks a struct method allowed to mutate `this` in place."],
  ["static", "Marks a struct-level constant, field, or method."],
  ["with", "Creates a modified copy of a struct (`p with { x: 10 }`)."],
  ["public", "Member visibility accessible everywhere (default)."],
  ["private", "Member visibility restricted to the declaring struct (`private` or `private(set)`)."],
  ["import", "Imports a built-in module (`\"io\"`, `\"math\"`, `\"linalg\"`) or local `.qed` file."],
  ["if", "Conditional expression (`if cond { ... } else { ... }`)."],
  ["else", "Fallback branch for an `if` expression."],
  ["while", "Loop expression; returns `T?` when exiting with `break <value>`."],
  ["for", "Iterates over any collection, vector, matrix (rows), map (keys), or string."],
  ["in", "Membership check (`x in xs`) or `for` loop binder (`for x in xs`)."],
  ["match", "Pattern-matching expression (`match x { 1 => ..., _ => ... }`)."],
  ["return", "Returns a value from the enclosing function."],
  ["break", "Exits the enclosing loop, optionally yielding a value (`break v;`)."],
  ["continue", "Skips to the next iteration of the enclosing loop."],
  ["try", "Executes a block with `catch` error handling and/or `finally` cleanup."],
  ["catch", "Pattern-matches thrown `Error` implementations (`catch { e: MathError => ... }`)."],
  ["finally", "Cleanup block that always runs when leaving a `try` expression."],
  ["throw", "Throws an `Error` (or implementation) instance (`throw MathError(\"...\");`)."],
  ["throws", "Declares the `Error` type a function or method may throw (`: Double throws MathError`)."],
  ["true", "Boolean true literal."],
  ["false", "Boolean false literal."],
  ["None", "Empty optional value."],
  ["cross", "3D vector cross product (`u cross v`)."],
  ["union", "Set union (`a union b`)."],
  ["inter", "Set intersection (`a inter b`)."],
  ["within", "Dynamic tolerance for approximate equality (`a ~= b within 1e-4`, alias `±`)."],
  ["div", "Truncating integer division (`7 div 2 == 3`)."],
  ["to", "Inclusive range bound (`[1 to 5]`)."],
  ["until", "Exclusive range bound (`[0 until 5]`)."],
  ["by", "Range step size (`[0 to 10 by 2]`)."],
];

export interface IntelliSenseOptions {
  readonly file?: string;
  readonly moduleLoader?: ModuleLoader;
  readonly availableFiles?: readonly string[];
}

export interface HoverResult extends HoverEntry { }

export interface CompletionItem {
  readonly label: string;
  readonly kind: SymbolKind;
  readonly detail: string;
  readonly doc?: string;
  readonly insertText: string;
  readonly sortPriority: number;
}

export interface CompletionResult {
  readonly items: readonly CompletionItem[];
  readonly replaceStartCol: number;
  readonly replaceEndCol: number;
  readonly triggerKind: "member" | "import" | "type" | "identifier";
}

function formatOverloadDetail(ov: FuncOverload): string {
  const params = ov.hasParens
    ? `(${ov.params
      .map((p, i) => (ov.inoutParams?.[i] ? `inout ${typeToString(p)}` : typeToString(p)))
      .join(", ")})`
    : "";
  const ret = ov.returnType ? `: ${typeToString(ov.returnType)}` : "";
  return `${params}${ret}`;
}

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

function unclosedClosers(text: string): string {
  const stack: string[] = [];
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "(") stack.push(")");
    else if (ch === "[") stack.push("]");
    else if ((ch === ")" || ch === "]") && stack[stack.length - 1] === ch) stack.pop();
  }
  return stack.reverse().join("");
}

function runChecker(
  source: string,
  options: IntelliSenseOptions,
  extra: { collectIntelliSense?: boolean; completionProbe?: string }
): TypeChecker | undefined {
  let tokens;
  try {
    tokens = tokenize(source);
  } catch {
    return undefined;
  }
  const parsed = new Parser(tokens).parseProgram();
  const checker = new TypeChecker({
    moduleLoader: options.moduleLoader,
    collectIntelliSense: extra.collectIntelliSense,
    completionProbe: extra.completionProbe,
  });
  checker.checkProgram(parsed.stmts);
  return checker;
}

export function getHover(
  source: string,
  line: number,
  col: number,
  options: IntelliSenseOptions = {}
): HoverResult | null {
  const checker = runChecker(source, options, { collectIntelliSense: true });
  if (!checker) return null;

  const matches = checker.hoverEntries.filter(
    (entry) =>
      entry.line === line &&
      col >= entry.column &&
      col < entry.column + entry.length
  );

  if (matches.length === 0) return null;
  matches.sort((a, b) => a.length - b.length);
  return matches[0];
}

function buildMemberItems(
  objType: Type,
  checker: TypeChecker,
  currentStruct?: string
): CompletionItem[] {
  const items: CompletionItem[] = [];
  const seen = new Set<string>();

  if (objType.kind === "Struct") {
    for (const [name, field] of checker.getStructFields(objType.name, currentStruct)) {
      seen.add(name);
      const vis = field.getVisibility === "public" ? "" : `${field.getVisibility} `;
      items.push({
        label: name,
        kind: "field",
        detail: `${vis}${typeToString(field.type)}`,
        doc: field.doc,
        insertText: name,
        sortPriority: 0,
      });
    }

    for (const [name, overloads] of checker.getStructMethods(objType.name, currentStruct)) {
      if (name === "init") continue;
      seen.add(name);
      for (const m of overloads) {
        const vis = m.visibility === "public" ? "" : `${m.visibility} `;
        items.push({
          label: name,
          kind: "method",
          detail: `${vis}${formatOverloadDetail(m)}`,
          doc: m.doc,
          insertText: name,
          sortPriority: 1,
        });
      }
    }
  }

  if (objType.kind === "Trait") {
    for (const [name, overloads] of checker.getTraitMethods(objType.name)) {
      if (name === "init") continue;
      seen.add(name);
      for (const m of overloads) {
        const vis = m.visibility === "public" ? "" : `${m.visibility} `;
        items.push({
          label: name,
          kind: "method",
          detail: `${vis}${formatOverloadDetail(m)}`,
          doc: m.doc,
          insertText: name,
          sortPriority: 1,
        });
      }
    }
  }

  if (objType.kind === "Enum") {
    for (const [name, overloads] of checker.getEnumMethods(objType.name, currentStruct)) {
      seen.add(name);
      for (const m of overloads) {
        const vis = m.visibility === "public" ? "" : `${m.visibility} `;
        items.push({
          label: name,
          kind: "method",
          detail: `${vis}${formatOverloadDetail(m)}`,
          doc: m.doc,
          insertText: name,
          sortPriority: 1,
        });
      }
    }
  }

  for (const builtin of getBuiltinMembers(objType)) {
    if (seen.has(builtin.name)) continue;
    items.push({
      label: builtin.name,
      kind: builtin.type.kind === "Function" ? "method" : "property",
      detail: typeToString(builtin.type),
      doc: builtin.doc,
      insertText: builtin.name,
      sortPriority: 2,
    });
  }

  return items;
}

function buildStaticMemberItems(
  structName: string,
  checker: TypeChecker,
  currentStruct?: string
): CompletionItem[] {
  const items: CompletionItem[] = [];
  const st = checker.getStructs().get(structName);
  if (!st) return items;

  for (const [name, field] of st.staticFields) {
    if (!checker.isMemberAccessible(field.getVisibility, st.name, currentStruct)) continue;
    const vis = field.getVisibility === "public" ? "" : `${field.getVisibility} `;
    items.push({
      label: name,
      kind: "field",
      detail: `${vis}static ${typeToString(field.type)}`,
      doc: field.doc,
      insertText: name,
      sortPriority: 0,
    });
  }

  for (const [name, overloads] of st.staticMethods) {
    if (name.startsWith("op$")) continue;
    for (const m of overloads) {
      if (!checker.isMemberAccessible(m.visibility, st.name, currentStruct)) continue;
      const vis = m.visibility === "public" ? "" : `${m.visibility} `;
      items.push({
        label: name,
        kind: "method",
        detail: `${vis}static ${formatOverloadDetail(m)}`,
        doc: m.doc,
        insertText: name,
        sortPriority: 1,
      });
    }
  }

  return items;
}

function buildEnumMemberItems(
  enumName: string,
  checker: TypeChecker,
  currentOwner?: string
): CompletionItem[] {
  const items: CompletionItem[] = [];
  const en = checker.getEnums().get(enumName);
  if (!en) return items;

  for (const [name, v] of en.variants) {
    const fieldList = [...v.fields.entries()]
      .map(([fn, info]) => `${fn}: ${typeToString(info.type)}`)
      .join(", ");
    items.push({
      label: name,
      kind: "field",
      detail: v.hasFields ? `{ ${fieldList} }` : en.name,
      doc: v.doc,
      insertText: name,
      sortPriority: 0,
    });
  }

  for (const [name, field] of en.staticFields) {
    if (!checker.isMemberAccessible(field.getVisibility, en.name, currentOwner)) continue;
    const vis = field.getVisibility === "public" ? "" : `${field.getVisibility} `;
    items.push({
      label: name,
      kind: "field",
      detail: `${vis}static ${typeToString(field.type)}`,
      doc: field.doc,
      insertText: name,
      sortPriority: 1,
    });
  }

  for (const [name, overloads] of en.staticMethods) {
    if (name.startsWith("op$")) continue;
    for (const m of overloads) {
      if (!checker.isMemberAccessible(m.visibility, en.name, currentOwner)) continue;
      const vis = m.visibility === "public" ? "" : `${m.visibility} `;
      items.push({
        label: name,
        kind: "method",
        detail: `${vis}static ${formatOverloadDetail(m)}`,
        doc: m.doc,
        insertText: name,
        sortPriority: 2,
      });
    }
  }

  return items;
}

function buildTypeItems(checker: TypeChecker, allowVoid: boolean): CompletionItem[] {
  const items: CompletionItem[] = [];

  for (const [name, doc] of BUILTIN_TYPE_DOCS) {
    if (name === "Void" && !allowVoid) continue;
    if (name === "None") continue;
    items.push({
      label: name,
      kind: "type",
      detail: "built-in type",
      doc,
      insertText: name,
      sortPriority: 1,
    });
  }

  for (const [name, st] of checker.getStructs()) {
    items.push({
      label: name,
      kind: "struct",
      detail: st.directTraits.length > 0 ? `struct : ${st.directTraits.join(", ")}` : "struct",
      doc: st.doc,
      insertText: name,
      sortPriority: 0,
    });
  }

  for (const [name, tr] of checker.getTraits()) {
    items.push({
      label: name,
      kind: "trait",
      detail: tr.parents.length > 0 ? `trait : ${tr.parents.join(", ")}` : "trait",
      doc: tr.doc,
      insertText: name,
      sortPriority: 0,
    });
  }

  for (const [name, en] of checker.getEnums()) {
    items.push({
      label: name,
      kind: "enum",
      detail: en.directTraits.length > 0 ? `enum : ${en.directTraits.join(", ")}` : "enum",
      doc: en.doc,
      insertText: name,
      sortPriority: 0,
    });
  }

  return items;
}

function buildIdentifierItems(
  symbols: ReadonlyMap<string, SymbolEntry>,
  checker: TypeChecker,
  ctx: { inStruct: boolean; inMethod: boolean }
): CompletionItem[] {
  const items: CompletionItem[] = [];

  for (const [name, entry] of symbols) {
    if (entry.overloads) {
      for (const ov of entry.overloads) {
        items.push({
          label: name,
          kind: "function",
          detail: formatOverloadDetail(ov),
          doc: ov.doc,
          insertText: name,
          sortPriority: 0,
        });
      }
    } else {
      items.push({
        label: name,
        kind: entry.type.kind === "Function" ? "function" : entry.isConst ? "const" : "variable",
        detail: typeToString(entry.type),
        doc: entry.doc,
        insertText: name,
        sortPriority: 0,
      });
    }
  }

  for (const [name, st] of checker.getStructs()) {
    items.push({
      label: name,
      kind: "struct",
      detail: st.directTraits.length > 0 ? `struct : ${st.directTraits.join(", ")}` : "struct",
      doc: st.doc,
      insertText: name,
      sortPriority: 1,
    });
  }

  for (const [name, tr] of checker.getTraits()) {
    items.push({
      label: name,
      kind: "trait",
      detail: tr.parents.length > 0 ? `trait : ${tr.parents.join(", ")}` : "trait",
      doc: tr.doc,
      insertText: name,
      sortPriority: 1,
    });
  }

  for (const [name, en] of checker.getEnums()) {
    items.push({
      label: name,
      kind: "enum",
      detail: en.directTraits.length > 0 ? `enum : ${en.directTraits.join(", ")}` : "enum",
      doc: en.doc,
      insertText: name,
      sortPriority: 1,
    });
  }

  for (const [name, info] of COLLECTION_CONSTRUCTOR_DOCS) {
    items.push({
      label: name,
      kind: "type",
      detail: info.signature,
      doc: info.doc,
      insertText: name,
      sortPriority: 2,
    });
  }

  if (ctx.inStruct) {
    items.push({
      label: "this",
      kind: "keyword",
      detail: "current value",
      doc: "Reference to the current struct value.",
      insertText: "this",
      sortPriority: 0,
    });
  }

  for (const [kw, doc] of KEYWORD_DOCS) {
    items.push({
      label: kw,
      kind: "keyword",
      detail: "keyword",
      doc,
      insertText: kw,
      sortPriority: 3,
    });
  }

  return items;
}

function filterAndSort(items: readonly CompletionItem[], prefix: string): CompletionItem[] {
  const lower = prefix.toLowerCase();
  const filtered = lower
    ? items.filter((it) => it.label.toLowerCase().includes(lower))
    : [...items];

  filtered.sort((a, b) => {
    if (lower) {
      const aStarts = a.label.toLowerCase().startsWith(lower) ? 0 : 1;
      const bStarts = b.label.toLowerCase().startsWith(lower) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
    }
    if (a.sortPriority !== b.sortPriority) return a.sortPriority - b.sortPriority;
    return a.label.localeCompare(b.label);
  });

  return filtered;
}

function buildProbeCandidates(
  lines: readonly string[],
  lineIdx: number,
  beforePrefix: string,
  afterCursor: string
): string[] {
  const splice = (replacementLine: string): string => {
    const copy = [...lines];
    copy[lineIdx] = replacementLine;
    return copy.join("\n");
  };

  const candidates: string[] = [];
  const trimmedBefore = beforePrefix.trimEnd();
  const closers = unclosedClosers(beforePrefix);

  candidates.push(splice(`${beforePrefix}${PROBE_IDENT}${afterCursor}`));

  if (trimmedBefore.endsWith(":") || trimmedBefore.endsWith("->") || trimmedBefore.endsWith("<")) {
    const angleClose = trimmedBefore.endsWith("<") ? ">" : "";
    if (/^\s*(?:(?:public|private(?:\s*\(\s*set\s*\))?|static)\s+)*(let|const)\b/.test(beforePrefix)) {
      candidates.push(splice(`${beforePrefix}${PROBE_IDENT}${angleClose} = None;`));
    } else if (/^\s*(?:(?:public|private|static|mutating)\s+)*func\b/.test(beforePrefix)) {
      candidates.push(splice(`${beforePrefix}${PROBE_IDENT}${angleClose}${closers} {}`));
    }
  }

  candidates.push(splice(`${beforePrefix}${PROBE_IDENT}${closers};`));

  if (/^\s*(if|else\s+if|while|for|match)\b/.test(beforePrefix)) {
    candidates.push(splice(`${beforePrefix}${PROBE_IDENT}${closers} {}`));
  }

  return candidates;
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

  if (isInsideCommentOrString(beforeCursor)) {
    return { items: [], replaceStartCol: safeCol, replaceEndCol: safeCol, triggerKind: "identifier" };
  }

  const identMatch = beforeCursor.match(/[a-zA-Z_\u0370-\u03FF][a-zA-Z0-9_\u0370-\u03FF]*$/);
  const prefix = identMatch ? identMatch[0] : "";
  const replaceStartCol = safeCol - prefix.length;
  const beforePrefix = beforeCursor.slice(0, beforeCursor.length - prefix.length);

  // Run probe candidates through the real TypeChecker
  const candidates = buildProbeCandidates(lines, lineIdx, beforePrefix, afterCursor);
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
