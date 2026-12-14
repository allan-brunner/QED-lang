import { Expr, MatchArm, Pattern, TypeNode, Visibility } from "../ast.js";
import { TypeCheckError } from "../diagnostics.js";
import { FuncOverload, DefinitionLocation } from "../scope.js";
import { Token } from "../token.js";
import {
  Type,
  isAssignable,
  isRepresentationSubtype,
  typeEquals,
  typeToString,
} from "../types.js";
import {
  CompletionProbe,
  EnumInfo,
  MethodInfo,
  StructInfo,
  SymbolKind,
  TraitInfo,
} from "./model.js";

export interface PatternCheckerContext {
  readonly structs: ReadonlyMap<string, StructInfo>;
  readonly traits: ReadonlyMap<string, TraitInfo>;
  readonly enums: ReadonlyMap<string, EnumInfo>;
  readonly completionProbe?: string;
  readonly currentOwnerName?: string;
  readonly setProbe: (probe: CompletionProbe) => void;
  readonly checkExpr: (expr: Expr, expected?: Type) => Type;
  readonly resolveTypeNode: (node: TypeNode) => Type;
  readonly conformsTo: (sub: string, sup: string) => boolean;
  readonly lookupTraitMethods: (traitName: string, methodName: string) => MethodInfo[];
  readonly assertMemberAccessible: (
    visibility: Visibility,
    declaringStruct: string,
    kind: "field" | "method" | "constructor",
    name: string,
    token: Token
  ) => void;
  readonly visPrefix: (v: Visibility) => string;
  readonly formatOverloadSig: (name: string, ov: FuncOverload, prefix?: string) => string;
  readonly recordHover: (token: Token, kind: SymbolKind, signature: string, doc?: string, definition?: DefinitionLocation) => void;
  readonly recordThrownError: (errType: Type, token: Token) => void;
}

export function checkPattern(
  ctx: PatternCheckerContext,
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
      const litType = ctx.checkExpr(pat.expr, subjectType);
      if (!isAssignable(litType, subjectType, ctx.conformsTo)) {
        throw new TypeCheckError(
          `Pattern of type '${typeToString(litType)}' cannot match value of type '${typeToString(subjectType)}'.`,
          pat.token
        );
      }
      return;
    }

    case "BindingPat": {
      const name = pat.name.lexeme;
      if (ctx.completionProbe && name === ctx.completionProbe) {
        ctx.setProbe({ kind: "pattern", subjectType, currentOwner: ctx.currentOwnerName });
        return;
      }
      if (ctx.structs.has(name) || ctx.traits.has(name) || ctx.enums.has(name)) {
        const hint = ctx.enums.has(name)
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
      const targetType = ctx.resolveTypeNode(pat.typeAnnotation);
      const compatible =
        typeEquals(targetType, subjectType) ||
        (subjectType.kind === "Trait" &&
          ((targetType.kind === "Struct" && ctx.conformsTo(targetType.name, subjectType.name)) ||
            (targetType.kind === "Enum" && ctx.conformsTo(targetType.name, subjectType.name)) ||
            targetType.kind === "Trait")) ||
        ((subjectType.kind === "Struct" || subjectType.kind === "Enum") &&
          targetType.kind === "Trait" &&
          ctx.conformsTo(subjectType.name, targetType.name));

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
      checkPattern(ctx, pat.inner, subjectType.inner, bindings, inOrPat);
      return;
    }

    case "StructPat": {
      const typeName = pat.typeName.lexeme;
      if (ctx.enums.has(typeName)) {
        throw new TypeCheckError(
          `Use '${typeName}.Variant { ... }' to destructure enum '${typeName}'.`,
          pat.typeName
        );
      }
      const st = ctx.structs.get(typeName);
      const tr = ctx.traits.get(typeName);
      if (!st && !tr) {
        throw new TypeCheckError(`Unknown struct or trait '${typeName}' in pattern.`, pat.typeName);
      }

      if (st) {
        const ok =
          (subjectType.kind === "Struct" && subjectType.name === st.name) ||
          (subjectType.kind === "Trait" && ctx.conformsTo(st.name, subjectType.name));
        if (!ok) {
          throw new TypeCheckError(
            `Struct pattern '${st.name}' cannot match value of type '${typeToString(subjectType)}'.`,
            pat.typeName
          );
        }
        const trStr = st.directTraits.length > 0 ? ` : ${st.directTraits.join(", ")}` : "";
        ctx.recordHover(pat.typeName, "struct", `struct ${st.name}${trStr}`, st.doc, st.definition);
      } else if (tr) {
        const ok =
          subjectType.kind === "Trait" ||
          ((subjectType.kind === "Struct" || subjectType.kind === "Enum") &&
            ctx.conformsTo(subjectType.name, tr.name));
        if (!ok) {
          throw new TypeCheckError(
            `Trait pattern '${tr.name}' cannot match value of type '${typeToString(subjectType)}'.`,
            pat.typeName
          );
        }
        ctx.recordHover(pat.typeName, "trait", `trait ${tr.name}`, tr.doc, tr.definition);
      }

      const seen = new Set<string>();
      for (const fp of pat.fields) {
        const prop = fp.field.lexeme;
        if (ctx.completionProbe && prop === ctx.completionProbe && st) {
          ctx.setProbe({
            kind: "structFields",
            structName: st.name,
            provided: seen,
            writeOnly: false,
            currentOwner: ctx.currentOwnerName,
          });
          return;
        }
        if (seen.has(prop)) {
          throw new TypeCheckError(`Duplicate field '${prop}' in '${typeName}' pattern.`, fp.field);
        }
        seen.add(prop);

        let fieldType: Type | undefined;
        if (st) {
          const field = st.fields.get(prop);
          if (field) {
            ctx.assertMemberAccessible(field.getVisibility, st.name, "field", prop, fp.field);
            fieldType = field.type;
            ctx.recordHover(
              fp.field,
              "field",
              `${ctx.visPrefix(field.getVisibility)}${field.isConst ? "const" : "let"} ${st.name}.${prop}: ${typeToString(field.type)}`,
              field.doc,
              field.definition
            );
          } else {
            const getter = (st.methods.get(prop) ?? []).find((m) => !m.hasParens && !m.isMutating);
            if (getter) {
              ctx.assertMemberAccessible(getter.visibility, st.name, "method", prop, fp.field);
              if (getter.returnType === undefined) {
                throw new TypeCheckError(
                  `Getter '${prop}' is referenced before its return type is inferred; add an explicit return type.`,
                  fp.field
                );
              }
              if (getter.throwsType) ctx.recordThrownError(getter.throwsType, fp.field);
              fieldType = getter.returnType;
              ctx.recordHover(fp.field, "method", ctx.formatOverloadSig(`${st.name}.${prop}`, getter), getter.doc, getter.definition);
            }
          }
        } else if (tr) {
          const getter = ctx.lookupTraitMethods(tr.name, prop).find((m) => !m.hasParens && !m.isMutating);
          if (getter) {
            if (getter.throwsType) ctx.recordThrownError(getter.throwsType, fp.field);
            fieldType = getter.returnType!;
            ctx.recordHover(fp.field, "method", ctx.formatOverloadSig(`${tr.name}.${prop}`, getter), getter.doc, getter.definition);
          }
        }

        if (!fieldType) {
          throw new TypeCheckError(
            `${st ? "Struct" : "Trait"} '${typeName}' has no readable field or getter '${prop}'.`,
            fp.field
          );
        }

        checkPattern(ctx, fp.pattern, fieldType, bindings, inOrPat);
      }
      return;
    }

    case "EnumPat": {
      const enumName = pat.enumName.lexeme;
      const varName = pat.variant.lexeme;
      const en = ctx.enums.get(enumName);
      if (ctx.completionProbe && varName === ctx.completionProbe && en) {
        ctx.setProbe({ kind: "enumMember", enumName, currentOwner: ctx.currentOwnerName });
        return;
      }
      if (!en) {
        throw new TypeCheckError(`Unknown enum '${enumName}' in pattern.`, pat.enumName);
      }
      const ok =
        (subjectType.kind === "Enum" && subjectType.name === enumName) ||
        (subjectType.kind === "Trait" && ctx.conformsTo(enumName, subjectType.name));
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
      ctx.recordHover(pat.enumName, "enum", `enum ${en.name}`, en.doc, en.definition);
      ctx.recordHover(pat.variant, "field", `${en.name}.${varName}`, variant.doc, variant.definition);

      const seen = new Set<string>();
      for (const fp of pat.fields) {
        const prop = fp.field.lexeme;
        if (ctx.completionProbe && prop === ctx.completionProbe) {
          ctx.setProbe({ kind: "variantFields", enumName, variantName: varName, provided: seen });
          return;
        }
        if (seen.has(prop)) {
          throw new TypeCheckError(`Duplicate field '${prop}' in '${enumName}.${varName}' pattern.`, fp.field);
        }
        seen.add(prop);
        const fInfo = variant.fields.get(prop);
        if (!fInfo) {
          throw new TypeCheckError(`Variant '${enumName}.${varName}' has no field '${prop}'.`, fp.field);
        }
        ctx.recordHover(fp.field, "field", `${enumName}.${varName}.${prop}: ${typeToString(fInfo.type)}`, undefined, {
          ...(en.definition?.file ? { file: en.definition.file } : {}),
          line: fInfo.token.line,
          column: fInfo.token.column,
        });
        checkPattern(ctx, fp.pattern, fInfo.type, bindings, inOrPat);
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
        checkPattern(ctx, pat.elements[i], subjectType.elements[i], bindings, inOrPat);
      }
      return;
    }

    case "OrPat": {
      for (const sub of pat.patterns) {
        checkPattern(ctx, sub, subjectType, bindings, true);
      }
      return;
    }
  }
}

export function isPatternIrrefutable(
  ctx: PatternCheckerContext,
  pat: Pattern,
  subjectType: Type
): boolean {
  switch (pat.kind) {
    case "WildcardPat":
    case "BindingPat":
      return true;

    case "TypedPat": {
      const targetType = ctx.resolveTypeNode(pat.typeAnnotation);
      return isRepresentationSubtype(subjectType, targetType, ctx.conformsTo);
    }

    case "StructPat": {
      const typeName = pat.typeName.lexeme;
      const st = ctx.structs.get(typeName);
      if (!st) {
        const tr = ctx.traits.get(typeName);
        if (!tr) return false;
        const coversType =
          (subjectType.kind === "Trait" || subjectType.kind === "Struct" || subjectType.kind === "Enum") &&
          ctx.conformsTo(subjectType.name, tr.name);
        if (!coversType) return false;
        return pat.fields.every((fp) => {
          const getter = ctx.lookupTraitMethods(tr.name, fp.field.lexeme).find((m) => !m.hasParens && !m.isMutating);
          return getter?.returnType !== undefined && isPatternIrrefutable(ctx, fp.pattern, getter.returnType);
        });
      }
      if (subjectType.kind !== "Struct" || subjectType.name !== st.name) return false;
      return pat.fields.every((fp) => {
        const field = st.fields.get(fp.field.lexeme);
        const fType =
          field?.type ??
          (st.methods.get(fp.field.lexeme) ?? []).find((m) => !m.hasParens && !m.isMutating)?.returnType;
        return fType !== undefined && isPatternIrrefutable(ctx, fp.pattern, fType);
      });
    }

    case "TuplePat":
      return (
        subjectType.kind === "Tuple" &&
        subjectType.elements.length === pat.elements.length &&
        pat.elements.every((p, i) => isPatternIrrefutable(ctx, p, subjectType.elements[i]))
      );

    case "OrPat":
      return pat.patterns.some((p) => isPatternIrrefutable(ctx, p, subjectType));

    default:
      return false;
  }
}

export function flattenOrPatterns(pats: readonly Pattern[]): Pattern[] {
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

export function findMissingInPatterns(
  ctx: PatternCheckerContext,
  subjectType: Type,
  rawPats: readonly Pattern[]
): string | undefined {
  const pats = flattenOrPatterns(rawPats);

  if (pats.some((p) => isPatternIrrefutable(ctx, p, subjectType))) {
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
        : findMissingInPatterns(ctx, subjectType.inner, someInners);

    if (hasNone && missingSome === undefined) return undefined;
    if (!hasNone && missingSome !== undefined) return "missing 'None' and 'Some(...)'";
    return !hasNone ? "missing 'None'" : `in 'Some(...)': ${missingSome}`;
  }

  if (subjectType.kind === "Enum") {
    const en = ctx.enums.get(subjectType.name);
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
            return fInfo !== undefined && isPatternIrrefutable(ctx, fp.pattern, fInfo.type);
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

export function findMissingMatchCases(
  ctx: PatternCheckerContext,
  subjectType: Type,
  arms: readonly MatchArm[]
): string | undefined {
  const unguarded = arms.filter((a) => !a.guard).map((a) => a.pattern);
  return findMissingInPatterns(ctx, subjectType, unguarded);
}
