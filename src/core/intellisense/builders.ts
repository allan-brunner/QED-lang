import { getBuiltinMembers, BUILTIN_TYPE_DOCS, COLLECTION_CONSTRUCTOR_DOCS } from "../builtins.js";
import { SymbolEntry } from "../scope.js";
import { TypeChecker } from "../typechecker.js";
import { Type, typeToString } from "../types.js";
import { CompletionItem, formatOverloadDetail, KEYWORD_DOCS } from "./docs.js";

export function buildMemberItems(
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
    const throwsStr = builtin.throwsType ? ` throws ${typeToString(builtin.throwsType)}` : "";
    items.push({
      label: builtin.name,
      kind: builtin.type.kind === "Function" ? "method" : "property",
      detail: `${typeToString(builtin.type)}${throwsStr}`,
      doc: builtin.doc,
      insertText: builtin.name,
      sortPriority: 2,
    });
  }

  return items;
}

export function buildStaticMemberItems(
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

export function buildEnumMemberItems(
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

export function buildTypeItems(checker: TypeChecker, allowVoid: boolean): CompletionItem[] {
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

export function buildIdentifierItems(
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

export function filterAndSort(items: readonly CompletionItem[], prefix: string): CompletionItem[] {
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

export function buildPatternItems(
  subjectType: Type,
  checker: TypeChecker
): CompletionItem[] {
  const items: CompletionItem[] = [];

  if (subjectType.kind === "Enum") {
    const en = checker.getEnums().get(subjectType.name);
    if (en) {
      for (const [vName, v] of en.variants) {
        const fields = [...v.fields.entries()]
          .map(([fn, info]) => `${fn}: ${typeToString(info.type)}`)
          .join(", ");
        const fieldNames = [...v.fields.keys()].join(", ");
        const label = `${en.name}.${vName}`;
        items.push({
          label,
          kind: "field",
          detail: v.hasFields ? `{ ${fields} }` : en.name,
          doc: v.doc,
          insertText: v.hasFields ? `${label} { ${fieldNames} }` : label,
          sortPriority: 0,
        });
      }
      items.push({
        label: en.name,
        kind: "enum",
        detail: "enum",
        doc: en.doc,
        insertText: en.name,
        sortPriority: 1,
      });
    }
  } else if (subjectType.kind === "Optional") {
    items.push(
      { label: "Some", kind: "keyword", detail: `Some(${typeToString(subjectType.inner)})`, insertText: "Some()", sortPriority: 0 },
      { label: "None", kind: "keyword", detail: "None", insertText: "None", sortPriority: 0 },
    );
  } else if (subjectType.kind === "Primitive" && subjectType.name === "Boolean") {
    items.push(
      { label: "true", kind: "keyword", detail: "Boolean", insertText: "true", sortPriority: 0 },
      { label: "false", kind: "keyword", detail: "Boolean", insertText: "false", sortPriority: 0 },
    );
  } else if (subjectType.kind === "Struct") {
    const st = checker.getStructs().get(subjectType.name);
    if (st) {
      items.push({ label: st.name, kind: "struct", detail: "struct", doc: st.doc, insertText: st.name, sortPriority: 0 });
    }
  } else if (subjectType.kind === "Trait") {
    for (const [name, st] of checker.getStructs()) {
      if (st.traits.has(subjectType.name)) {
        items.push({ label: name, kind: "struct", detail: `struct : ${subjectType.name}`, doc: st.doc, insertText: name, sortPriority: 0 });
      }
    }
    for (const [name, en] of checker.getEnums()) {
      if (en.traits.has(subjectType.name)) {
        items.push({ label: name, kind: "enum", detail: `enum : ${subjectType.name}`, doc: en.doc, insertText: name, sortPriority: 0 });
      }
    }
  }

  items.push({
    label: "_",
    kind: "keyword",
    detail: "wildcard (matches any value)",
    insertText: "_",
    sortPriority: 2,
  });

  return items;
}

export function buildVariantFieldItems(
  enumName: string,
  variantName: string,
  provided: ReadonlySet<string>,
  checker: TypeChecker
): CompletionItem[] {
  const items: CompletionItem[] = [];
  const variant = checker.getEnums().get(enumName)?.variants.get(variantName);
  if (!variant) return items;

  for (const [name, info] of variant.fields) {
    if (provided.has(name)) continue;
    items.push({
      label: name,
      kind: "field",
      detail: typeToString(info.type),
      insertText: name,
      sortPriority: 0,
    });
  }
  return items;
}

export function buildStructFieldItems(
  structName: string,
  provided: ReadonlySet<string>,
  writeOnly: boolean,
  checker: TypeChecker,
  currentOwner?: string
): CompletionItem[] {
  const items: CompletionItem[] = [];
  const st = checker.getStructs().get(structName);
  if (!st) return items;

  for (const [name, field] of st.fields) {
    if (provided.has(name)) continue;
    const vis = writeOnly ? field.setVisibility : field.getVisibility;
    if (!checker.isMemberAccessible(vis, st.name, currentOwner)) continue;
    items.push({
      label: name,
      kind: "field",
      detail: typeToString(field.type),
      doc: field.doc,
      insertText: name,
      sortPriority: 0,
    });
  }
  return items;
}
