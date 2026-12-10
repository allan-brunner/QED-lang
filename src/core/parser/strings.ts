import { Expr } from "../ast.js";
import { LexerError, ParseError } from "../diagnostics.js";
import { tokenize } from "../lexer.js";
import { Token } from "../token.js";

export function decodeStringSegment(raw: string, token: Token): string {
    let out = "";
    for (let i = 0; i < raw.length; i++) {
        if (raw[i] !== "\\") {
            out += raw[i];
            continue;
        }
        i++;
        const esc = raw[i];
        switch (esc) {
            case "\"": out += "\""; break;
            case "\\": out += "\\"; break;
            case "$": out += "$"; break;
            case "n": out += "\n"; break;
            case "r": out += "\r"; break;
            case "t": out += "\t"; break;
            case "0": out += "\0"; break;
            case "\n": break;
            case "\r":
                if (raw[i + 1] === "\n") i++;
                break;
            default:
                throw new ParseError(`Invalid escape sequence '\\${esc}'.`, token);
        }
    }
    return out;
}

export function parseStringLiteralExpr(
    token: Token,
    parseInterpExpr: (tokens: readonly Token[]) => Expr
): Expr {
    const raw = token.lexeme.slice(1, -1);
    const parts: Expr[] = [];
    let segStart = 0;
    let curLine = token.line;
    let curCol = token.column + 1;
    let hasInterp = false;

    const advancePos = (ch: string): void => {
        if (ch === "\n") {
            curLine++;
            curCol = 1;
        } else {
            curCol++;
        }
    };

    let i = 0;
    while (i < raw.length) {
        if (raw[i] === "\\") {
            advancePos(raw[i++]);
            if (i < raw.length) advancePos(raw[i++]);
            continue;
        }

        if (raw[i] === "$" && raw[i + 1] === "{") {
            hasInterp = true;
            if (i > segStart) {
                const text = decodeStringSegment(raw.slice(segStart, i), token);
                if (text.length > 0) parts.push({ kind: "StringLit", value: text, token });
            }

            const openLine = curLine;
            const openCol = curCol;
            advancePos("$");
            advancePos("{");
            i += 2;

            const exprStartIdx = i;
            const exprStartLine = curLine;
            const exprStartCol = curCol;

            const scanNestedStr = (): void => {
                while (i < raw.length) {
                    if (raw[i] === "\\") {
                        advancePos(raw[i++]);
                        if (i < raw.length) advancePos(raw[i++]);
                        continue;
                    }
                    if (raw[i] === "$" && raw[i + 1] === "{") {
                        advancePos(raw[i++]);
                        advancePos(raw[i++]);
                        scanBraces();
                        continue;
                    }
                    if (raw[i] === "\"") {
                        advancePos(raw[i++]);
                        return;
                    }
                    advancePos(raw[i++]);
                }
            };

            const scanBraces = (): boolean => {
                let depth = 1;
                while (i < raw.length && depth > 0) {
                    if (raw[i] === "\"") {
                        advancePos(raw[i++]);
                        scanNestedStr();
                        continue;
                    }
                    if (raw[i] === "/" && raw[i + 1] === "/") {
                        while (i < raw.length && raw[i] !== "\n") advancePos(raw[i++]);
                        continue;
                    }
                    if (raw[i] === "{") depth++;
                    else if (raw[i] === "}") depth--;
                    advancePos(raw[i++]);
                }
                return depth === 0;
            };

            if (!scanBraces()) {
                throw new ParseError("Unterminated '${...}' interpolation in string literal.", {
                    ...token,
                    line: openLine,
                    column: openCol,
                    lexeme: "${",
                });
            }

            const exprSrc = raw.slice(exprStartIdx, i - 1);
            if (exprSrc.trim().length === 0) {
                throw new ParseError("Empty interpolation '${}' in string literal.", {
                    ...token,
                    line: openLine,
                    column: openCol,
                    lexeme: "${}",
                });
            }

            let subTokens: Token[];
            try {
                subTokens = tokenize(exprSrc);
            } catch (err) {
                if (err instanceof LexerError) {
                    const shiftedLine = exprStartLine + err.line - 1;
                    const shiftedCol = err.line === 1 ? exprStartCol + err.column - 1 : err.column;
                    throw new ParseError(err.message, { ...token, line: shiftedLine, column: shiftedCol });
                }
                throw err;
            }

            const shifted = subTokens.map((t) => ({
                ...t,
                line: exprStartLine + t.line - 1,
                column: t.line === 1 ? exprStartCol + t.column - 1 : t.column,
            }));
            parts.push(parseInterpExpr(shifted));
            segStart = i;
            continue;
        }

        advancePos(raw[i++]);
    }

    if (!hasInterp) {
        return { kind: "StringLit", value: decodeStringSegment(raw, token), token };
    }

    if (segStart < raw.length) {
        const tail = decodeStringSegment(raw.slice(segStart), token);
        if (tail.length > 0) parts.push({ kind: "StringLit", value: tail, token });
    }

    return { kind: "StringInterp", parts, token };
}