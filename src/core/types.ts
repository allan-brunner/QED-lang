export type NumericPrimitiveName = "Int" | "BigInt" | "Float" | "Double" | "Complex";

export type PrimitiveName =
  | "Int"
  | "BigInt"
  | "Float"
  | "Double"
  | "Complex"
  | "Boolean"
  | "String"
  | "None"
  | "Void"
  | "Never";

export type Type =
  | { readonly kind: "Any" }
  | { readonly kind: "Primitive"; readonly name: PrimitiveName }
  | { readonly kind: "Optional"; readonly inner: Type }
  | { readonly kind: "List"; readonly element: Type }
  | { readonly kind: "Set"; readonly element: Type }
  | { readonly kind: "Deque"; readonly element: Type }
  | { readonly kind: "Heap"; readonly element: Type }
  | { readonly kind: "Map"; readonly key: Type; readonly value: Type }
  | { readonly kind: "Vector"; readonly element: Type }
  | { readonly kind: "Matrix"; readonly element: Type }
  | { readonly kind: "Function"; readonly params: readonly Type[]; readonly inoutParams?: readonly boolean[]; readonly returnType: Type; readonly throwsType?: Type; readonly hasParens?: boolean; }
  | { readonly kind: "Struct"; readonly name: string }
  | { readonly kind: "Trait"; readonly name: string }
  | { readonly kind: "Enum"; readonly name: string }
  | { readonly kind: "Tuple"; readonly elements: readonly Type[] };

export type ConformationChecker = (sub: string, sup: string) => boolean;

const NUMERIC_RANK: Partial<Record<PrimitiveName, number>> = {
  Int: 0,
  BigInt: 1,
  Float: 2,
  Double: 3,
  Complex: 4,
};

export function isNumeric(t: Type): boolean {
  return t.kind === "Primitive" && NUMERIC_RANK[t.name] !== undefined;
}

export function isInteger(t: Type): boolean {
  return t.kind === "Primitive" && (t.name === "Int" || t.name === "BigInt");
}

export function isOrdered(t: Type): boolean {
  if (t.kind === "Tuple") return t.elements.every(isOrdered);
  return isOrderedNumeric(t) || (t.kind === "Primitive" && t.name === "String");
}

export function isOrderedNumeric(t: Type): boolean {
  return isNumeric(t) && !(t.kind === "Primitive" && t.name === "Complex");
}

function isNominal(t: Type): t is Extract<Type, { kind: "Struct" | "Trait" }> {
  return t.kind === "Struct" || t.kind === "Trait" || t.kind === "Enum";
}

/**
 * Strict subtyping where runtime value representations are directly compatible
 * without emitting a CAST_NUM conversion.
 */
export function isRepresentationSubtype(
  source: Type,
  target: Type,
  conformsTo?: ConformationChecker
): boolean {
  if (target.kind === "Any") {
    return !(source.kind === "Primitive" && source.name === "Void");
  }
  if (source.kind === "Primitive" && source.name === "Never") return true;
  if (typeEquals(source, target)) return true;

  if (target.kind === "Optional") {
    if (source.kind === "Primitive" && source.name === "None") return true;
    return isRepresentationSubtype(source, target.inner, conformsTo);
  }

  if (isNominal(source) && target.kind === "Trait" && conformsTo) {
    return conformsTo(source.name, target.name);
  }

  if (source.kind === "Function" && target.kind === "Function") {
    return (
      source.params.length === target.params.length &&
      source.params.every((p, i) => typeEquals(p, target.params[i])) &&
      inoutModesEqual(source.inoutParams, target.inoutParams, source.params.length) &&
      isRepresentationSubtype(source.returnType, target.returnType, conformsTo) &&
      isThrowsCompatible(source.throwsType, target.throwsType, conformsTo)
    );
  }
  if (source.kind === "Tuple" && target.kind === "Tuple") {
    return (
      source.elements.length === target.elements.length &&
      source.elements.every((el, i) => isRepresentationSubtype(el, target.elements[i], conformsTo))
    );
  }

  return false;
}

export type CommonAncestorFinder = (a: string, b: string) => string | undefined;

export function inoutModesEqual(
  a?: readonly boolean[],
  b?: readonly boolean[],
  len = Math.max(a?.length ?? 0, b?.length ?? 0)
): boolean {
  for (let i = 0; i < len; i++) {
    if (Boolean(a?.[i]) !== Boolean(b?.[i])) return false;
  }
  return true;
}

export function paramsEqual(
  a: readonly Type[],
  b: readonly Type[],
  inoutA?: readonly boolean[],
  inoutB?: readonly boolean[]
): boolean {
  return (
    a.length === b.length &&
    a.every((t, i) => typeEquals(t, b[i])) &&
    inoutModesEqual(inoutA, inoutB, a.length)
  );
}

export function mangleFuncName(
  name: string,
  params: readonly Type[],
  inoutParams?: readonly boolean[]
): string {
  return `${name}$(${params
    .map((t, i) => (inoutParams?.[i] ? `inout ${typeToString(t)}` : typeToString(t)))
    .join(";")})`;
}

// Singleton helpers for common primitives
export const Types = {
  Any: { kind: "Any" } as const,
  Int: { kind: "Primitive", name: "Int" },
  BigInt: { kind: "Primitive", name: "BigInt" },
  Float: { kind: "Primitive", name: "Float" },
  Double: { kind: "Primitive", name: "Double" },
  Complex: { kind: "Primitive", name: "Complex" },
  Boolean: { kind: "Primitive", name: "Boolean" },
  String: { kind: "Primitive", name: "String" },
  None: { kind: "Primitive", name: "None" },
  Void: { kind: "Primitive", name: "Void" },
  Never: { kind: "Primitive", name: "Never" },
} as const satisfies Record<PrimitiveName | "Any", Type>;

export const optionalOf = (inner: Type): Type =>
  inner.kind === "Optional" ? inner : { kind: "Optional", inner };

export function typeToString(t: Type): string {
  switch (t.kind) {
    case "Any": return "Any";
    case "Primitive": return t.name;
    case "Optional": return `${typeToString(t.inner)}?`;
    case "List": return `List<${typeToString(t.element)}>`;
    case "Set": return `Set<${typeToString(t.element)}>`;
    case "Deque": return `Deque<${typeToString(t.element)}>`;
    case "Heap": return `Heap<${typeToString(t.element)}>`;
    case "Map": return `Map<${typeToString(t.key)}, ${typeToString(t.value)}>`;
    case "Vector": return `Vector<${typeToString(t.element)}>`;
    case "Matrix": return `Matrix<${typeToString(t.element)}>`;
    case "Struct": return t.name;
    case "Trait": return t.name;
    case "Enum": return t.name;
    case "Function": {
      const ps = t.params
        .map((p, i) => (t.inoutParams?.[i] ? `inout ${typeToString(p)}` : typeToString(p)))
        .join(", ");
      const th = t.throwsType ? ` throws ${typeToString(t.throwsType)}` : "";
      return `(${ps}) -> ${typeToString(t.returnType)}${th}`;
    }
    case "Tuple": return `(${t.elements.map(typeToString).join(", ")})`;
  }
}

export function typeEquals(a: Type, b: Type): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "Any": return b.kind === "Any";
    case "Primitive": return a.name === (b as typeof a).name;
    case "Optional": return typeEquals(a.inner, (b as typeof a).inner);
    case "List":
    case "Set":
    case "Deque":
    case "Heap": return typeEquals(a.element, (b as typeof a).element);
    case "Map": {
      const bm = b as typeof a;
      return typeEquals(a.key, bm.key) && typeEquals(a.value, bm.value);
    }
    case "Vector":
    case "Matrix": return typeEquals(a.element, (b as typeof a).element);
    case "Struct": return a.name === (b as typeof a).name;
    case "Trait": return a.name === (b as typeof a).name;
    case "Enum": return a.name === (b as typeof a).name;
    case "Function": {
      const bf = b as typeof a;
      const throwsEq =
        (!a.throwsType && !bf.throwsType) ||
        (Boolean(a.throwsType) && Boolean(bf.throwsType) && typeEquals(a.throwsType!, bf.throwsType!));
      return (
        a.params.length === bf.params.length &&
        inoutModesEqual(a.inoutParams, bf.inoutParams, a.params.length) &&
        a.params.every((p, i) => typeEquals(p, bf.params[i])) &&
        typeEquals(a.returnType, bf.returnType) &&
        throwsEq
      );
    }
    case "Tuple":
      return (
        b.kind === "Tuple" &&
        a.elements.length === b.elements.length &&
        a.elements.every((el, i) => typeEquals(el, b.elements[i]))
      );
  }
}

/**
 * Returns the widened numeric type for any two numeric operands,
 * or `undefined` if either operand is non-numeric.
 */
export function promoteNumeric(a: Type, b: Type): Type | undefined {
  if (a.kind !== "Primitive" || b.kind !== "Primitive") return undefined;
  const rankA = NUMERIC_RANK[a.name];
  const rankB = NUMERIC_RANK[b.name];
  if (rankA === undefined || rankB === undefined) return undefined;

  // Preserve precision when mixing BigInt with 32-bit Float
  if (
    (a.name === "BigInt" && b.name === "Float") ||
    (a.name === "Float" && b.name === "BigInt")
  ) {
    return Types.Double;
  }

  return rankA >= rankB ? a : b;
}

export function promoteInteger(a: Type, b: Type): Type | undefined {
  if (!isInteger(a) || !isInteger(b)) return undefined;
  return promoteNumeric(a, b);
}

export function isAssignable(source: Type, target: Type, conformsTo?: ConformationChecker): boolean {
  if (target.kind === "Any") {
    return !(source.kind === "Primitive" && source.name === "Void");
  }
  if (source.kind === "Primitive" && source.name === "Never") return true;
  if (typeEquals(source, target)) return true;

  if (target.kind === "Optional") {
    if (source.kind === "Primitive" && source.name === "None") return true;
    return isAssignable(source, target.inner, conformsTo);
  }

  if (isNominal(source) && target.kind === "Trait" && conformsTo) {
    return conformsTo(source.name, target.name);
  }

  if (source.kind === "Primitive" && target.kind === "Primitive") {
    const rankS = NUMERIC_RANK[source.name];
    const rankT = NUMERIC_RANK[target.name];
    if (rankS !== undefined && rankT !== undefined && rankS <= rankT) {
      return !(source.name === "BigInt" && target.name === "Float");
    }
  }

  if (source.kind === "Vector" && target.kind === "Vector") {
    return isAssignable(source.element, target.element, conformsTo);
  }
  if (source.kind === "Matrix" && target.kind === "Matrix") {
    return isAssignable(source.element, target.element, conformsTo);
  }

  if (source.kind === "Function" && target.kind === "Function") {
    return (
      source.params.length === target.params.length &&
      source.params.every((p, i) => typeEquals(p, target.params[i])) &&
      inoutModesEqual(source.inoutParams, target.inoutParams, source.params.length) &&
      isRepresentationSubtype(source.returnType, target.returnType, conformsTo) &&
      isThrowsCompatible(source.throwsType, target.throwsType, conformsTo)
    );
  }

  if (source.kind === "Tuple" && target.kind === "Tuple") {
    return (
      source.elements.length === target.elements.length &&
      source.elements.every((el, i) => isRepresentationSubtype(el, target.elements[i], conformsTo))
    );
  }

  return false;
}

export function isThrowsCompatible(
  source?: Type,
  target?: Type,
  conformsTo?: ConformationChecker
): boolean {
  if (!source) return true;
  if (!target) return false;
  if (typeEquals(source, target)) return true;
  if (isNominal(source) && target.kind === "Trait" && conformsTo) {
    return conformsTo(source.name, target.name);
  }
  return false;
}

export function unwrapOptional(t?: Type): Type | undefined {
  return t?.kind === "Optional" ? t.inner : t;
}

export function wrapOptionalResult(t: Type): Type {
  if (t.kind === "Primitive" && (t.name === "Void" || t.name === "Never")) {
    return Types.Void;
  }
  return t.kind === "Optional" ? t : optionalOf(t);
}

/**
 * Finds the narrowest shared type for two expressions, or `undefined` if incompatible.
 */
export function commonType(a: Type, b: Type, conformsTo?: ConformationChecker, commonAncestor?: CommonAncestorFinder): Type | undefined {
  if (typeEquals(a, b)) return a;
  if (a.kind === "Primitive" && a.name === "Never") return b;
  if (b.kind === "Primitive" && b.name === "Never") return a;

  if (a.kind === "Primitive" && a.name === "None") return optionalOf(b);
  if (b.kind === "Primitive" && b.name === "None") return optionalOf(a);

  if (a.kind === "Optional" || b.kind === "Optional") {
    const innerA = a.kind === "Optional" ? a.inner : a;
    const innerB = b.kind === "Optional" ? b.inner : b;
    const merged = commonType(innerA, innerB, conformsTo);
    return merged ? optionalOf(merged) : undefined;
  }

  const num = promoteNumeric(a, b);
  if (num) return num;

  if (a.kind === "Vector" && b.kind === "Vector") {
    const elem = promoteNumeric(a.element, b.element);
    return elem ? { kind: "Vector", element: elem } : undefined;
  }
  if (a.kind === "Matrix" && b.kind === "Matrix") {
    const elem = promoteNumeric(a.element, b.element);
    return elem ? { kind: "Matrix", element: elem } : undefined;
  }
  if (a.kind === "Tuple" && b.kind === "Tuple" && a.elements.length === b.elements.length) {
    const merged: Type[] = [];
    for (let i = 0; i < a.elements.length; i++) {
      const m = commonType(a.elements[i], b.elements[i], conformsTo, commonAncestor);
      if (!m || !isRepresentationSubtype(a.elements[i], m, conformsTo) || !isRepresentationSubtype(b.elements[i], m, conformsTo)) {
        return undefined;
      }
      merged.push(m);
    }
    return { kind: "Tuple", elements: merged };
  }

  if (isAssignable(a, b, conformsTo)) return b;
  if (isAssignable(b, a, conformsTo)) return a;
  if (isNominal(a) && isNominal(b) && commonAncestor) {
    const anc = commonAncestor(a.name, b.name);
    if (anc) return { kind: "Trait", name: anc };
  }
  return undefined;
}
