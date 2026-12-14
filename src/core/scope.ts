import { Type } from "./types.js";

export interface DefinitionLocation {
  readonly file?: string;
  readonly line: number;
  readonly column: number;
}

export interface FuncOverload {
  readonly params: readonly Type[];
  readonly inoutParams?: readonly boolean[];
  returnType?: Type;
  readonly throwsType?: Type;
  readonly hasParens: boolean;
  readonly mangledName: string;
  readonly doc?: string;
  readonly definition?: DefinitionLocation;
}

export interface SymbolEntry {
  readonly type: Type;
  readonly isConst: boolean;
  readonly isInout?: boolean;
  readonly overloads?: FuncOverload[];
  readonly doc?: string;
  readonly definition?: DefinitionLocation;
}

export class Scope {
  private readonly symbols = new Map<string, SymbolEntry>();

  constructor(public readonly parent?: Scope) { }

  define(name: string, entry: SymbolEntry): boolean {
    if (this.symbols.has(name)) return false;
    this.symbols.set(name, entry);
    return true;
  }

  lookup(name: string): SymbolEntry | undefined {
    return this.symbols.get(name) ?? this.parent?.lookup(name);
  }

  lookupOwn(name: string): SymbolEntry | undefined {
    return this.symbols.get(name);
  }

  lookupWithOwner(name: string): { readonly entry: SymbolEntry; readonly owner: Scope } | undefined {
    const own = this.symbols.get(name);
    if (own) return { entry: own, owner: this };
    return this.parent?.lookupWithOwner(name);
  }

  hasOwn(name: string): boolean {
    return this.symbols.has(name);
  }

  entries(): IterableIterator<[string, SymbolEntry]> {
    return this.symbols.entries();
  }
}
