import { Diagnostic, TypeCheckError } from "../diagnostics.js";
import { Scope } from "../scope.js";
import { Token } from "../token.js";
import { InitTracker } from "./model.js";

export type EnclosingHoisted = { readonly tracker: InitTracker; readonly key: string };

export function createInitTracker(scope: Scope): InitTracker {
  return {
    scope,
    currentIndex: 0,
    varIndex: new Map(),
    varNameByIndex: new Map(),
    captures: new Map(),
    deps: new Map(),
    refSites: [],
  };
}

export function findInitTracker(
  initStack: readonly InitTracker[],
  scope: Scope
): InitTracker | undefined {
  for (let i = initStack.length - 1; i >= 0; i--) {
    if (initStack[i].scope === scope) return initStack[i];
  }
  return undefined;
}

export function recordVarRead(
  initStack: readonly InitTracker[],
  enclosingHoisted: readonly EnclosingHoisted[],
  name: string,
  owner: Scope
): void {
  const tracker = findInitTracker(initStack, owner);
  if (!tracker) return;
  const vIdx = tracker.varIndex.get(name);
  if (vIdx === undefined) return;

  for (const enc of enclosingHoisted) {
    if (enc.tracker === tracker) {
      let set = tracker.captures.get(enc.key);
      if (!set) {
        set = new Set();
        tracker.captures.set(enc.key, set);
      }
      set.add(vIdx);
    }
  }
}

export function recordHoistedRef(
  initStack: readonly InitTracker[],
  enclosingHoisted: readonly EnclosingHoisted[],
  key: string,
  display: string,
  owner: Scope,
  token: Token
): void {
  const tracker = findInitTracker(initStack, owner);
  if (!tracker) return;

  let insideHoisted = false;
  for (const enc of enclosingHoisted) {
    if (enc.tracker === tracker) {
      insideHoisted = true;
      if (enc.key !== key) {
        let set = tracker.deps.get(enc.key);
        if (!set) {
          set = new Set();
          tracker.deps.set(enc.key, set);
        }
        set.add(key);
      }
    }
  }

  if (!insideHoisted) {
    tracker.refSites.push({ name: key, display, index: tracker.currentIndex, token });
  }
}

export function validateInitOrder(tracker: InitTracker, diagnostics: Diagnostic[]): void {
  if (tracker.refSites.length === 0) return;

  const maxCaptured = new Map<string, number>();
  const allKeys = new Set<string>([...tracker.captures.keys(), ...tracker.deps.keys()]);

  for (const key of allKeys) {
    const caps = tracker.captures.get(key);
    let maxIdx = -1;
    if (caps) {
      for (const idx of caps) if (idx > maxIdx) maxIdx = idx;
    }
    maxCaptured.set(key, maxIdx);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const [key, depSet] of tracker.deps) {
      let cur = maxCaptured.get(key) ?? -1;
      for (const dep of depSet) {
        const depMax = maxCaptured.get(dep) ?? -1;
        if (depMax > cur) {
          cur = depMax;
          changed = true;
        }
      }
      maxCaptured.set(key, cur);
    }
  }

  for (const ref of tracker.refSites) {
    const reqIdx = maxCaptured.get(ref.name) ?? -1;
    if (reqIdx >= ref.index) {
      const varName = tracker.varNameByIndex.get(reqIdx) ?? "variable";
      diagnostics.push(
        new TypeCheckError(
          `Cannot use '${ref.display}' before '${varName}' (captured by '${ref.display}') is initialized.`,
          ref.token
        ).toDiagnostic()
      );
    }
  }
}