export const PROBE_IDENT = "__qed_complete__";

export interface CursorContext {
  readonly blocked: boolean;
  readonly inInterpolation: boolean;
}

export function scanCursorContext(lines: readonly string[], lineIdx: number, colIdx: number): CursorContext {
  const stack: Array<{ kind: "str" } | { kind: "interp"; depth: number }> = [];
  let inBlockComment = false;

  for (let l = 0; l <= lineIdx; l++) {
    const text = lines[l] ?? "";
    const end = l === lineIdx ? Math.min(colIdx, text.length) : text.length;
    let i = 0;

    while (i < end) {
      const ch = text[i];
      const next = text[i + 1] ?? "";

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          i += 2;
        } else {
          i++;
        }
        continue;
      }

      const top = stack[stack.length - 1];
      if (top?.kind === "str") {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === "$" && next === "{") {
          stack.push({ kind: "interp", depth: 1 });
          i += 2;
          continue;
        }
        if (ch === "\"") {
          stack.pop();
        }
        i++;
        continue;
      }

      if (ch === "/" && next === "/") {
        if (l === lineIdx) return { blocked: true, inInterpolation: false };
        break;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i += 2;
        continue;
      }
      if (ch === "\"") {
        stack.push({ kind: "str" });
        i++;
        continue;
      }
      if (top?.kind === "interp") {
        if (ch === "{") top.depth++;
        else if (ch === "}") {
          top.depth--;
          if (top.depth === 0) stack.pop();
        }
      }
      i++;
    }
  }

  if (inBlockComment) return { blocked: true, inInterpolation: false };
  const top = stack[stack.length - 1];
  if (top?.kind === "str") return { blocked: true, inInterpolation: false };
  return { blocked: false, inInterpolation: top?.kind === "interp" };
}

function unclosedClosers(text: string): string {
  const stack: string[] = [];
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "(") stack.push(")");
    else if (ch === "[") stack.push("]");
    else if ((ch === ")" || ch === "]") && stack[stack.length - 1] === ch) stack.pop();
  }
  return stack.reverse().join("");
}

export function buildProbeCandidates(
  lines: readonly string[],
  lineIdx: number,
  beforePrefix: string,
  afterCursor: string,
  inInterpolation: boolean
): string[] {
  const splice = (replacementLine: string): string => {
    const copy = [...lines];
    copy[lineIdx] = replacementLine;
    return copy.join("\n");
  };

  const candidates: string[] = [];
  const trimmedBefore = beforePrefix.trimEnd();
  const closers = unclosedClosers(beforePrefix);

  if (inInterpolation) {
    candidates.push(splice(`${beforePrefix}${PROBE_IDENT}${afterCursor}`));
    candidates.push(splice(`${beforePrefix}${PROBE_IDENT}${closers}}"`));
    return candidates;
  }

  candidates.push(splice(`${beforePrefix}${PROBE_IDENT}${afterCursor}`));

  if (trimmedBefore.endsWith(":") || trimmedBefore.endsWith("->") || trimmedBefore.endsWith("<")) {
    const angleClose = trimmedBefore.endsWith("<") ? ">" : "";
    if (/^\s*(?:(?:public|private(?:\s*\(\s*set\s*\))?|static)\s+)*(let|const)\b/.test(beforePrefix)) {
      candidates.push(splice(`${beforePrefix}${PROBE_IDENT}${angleClose} = None;`));
    } else if (/^\s*(?:(?:public|private|static|mutating)\s+)*func\b/.test(beforePrefix)) {
      candidates.push(splice(`${beforePrefix}${PROBE_IDENT}${angleClose}${closers} {}`));
    }
  }

  // Pattern arm candidate (e.g. inside `match this { Expr.<cursor> }`)
  if (!/^\s*(let|const|func|struct|enum|trait|return|throw|import)\b/.test(beforePrefix)) {
    candidates.push(splice(`${beforePrefix}${PROBE_IDENT} => None,`));
  }

  // Brace field initializer / pattern candidate (e.g. `Expr.Add { <cursor> }` or `p with { <cursor> }`)
  if (trimmedBefore.endsWith("{") || trimmedBefore.endsWith(",")) {
    candidates.push(splice(`${beforePrefix}${PROBE_IDENT}: None }${closers};`));
  }

  candidates.push(splice(`${beforePrefix}${PROBE_IDENT}${closers};`));

  if (/^\s*(if|else\s+if|while|for|match)\b/.test(beforePrefix)) {
    candidates.push(splice(`${beforePrefix}${PROBE_IDENT}${closers} {}`));
  }

  return candidates;
}