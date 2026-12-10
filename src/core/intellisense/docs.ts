import { FuncOverload } from "../scope.js";
import { ModuleLoader, HoverEntry, SymbolKind } from "../typechecker.js";
import { typeToString } from "../types.js";

export const KEYWORD_DOCS: ReadonlyArray<readonly [string, string]> = [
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

export function formatOverloadDetail(ov: FuncOverload): string {
  const params = ov.hasParens
    ? `(${ov.params
      .map((p, i) => (ov.inoutParams?.[i] ? `inout ${typeToString(p)}` : typeToString(p)))
      .join(", ")})`
    : "";
  const ret = ov.returnType ? `: ${typeToString(ov.returnType)}` : "";
  return `${params}${ret}`;
}