import { Chunk, SourceLoc } from "./bytecode.js";

export interface UpvalueDesc {
  readonly isLocal: boolean;
  readonly index: number;
}

export type RangeIteratorState =
  | {
    readonly elemKind: "BigInt";
    cur: bigint;
    readonly end: bigint;
    readonly step: bigint;
    readonly inclusive: boolean;
  }
  | {
    readonly elemKind: "Int" | "Float" | "Double";
    readonly start: number;
    readonly end: number;
    readonly step: number;
    readonly inclusive: boolean;
    readonly eps: number;
    count: number;
  };

export interface Upvalue {
  locals: QValue[];
  slot: number;
}

export interface FunctionProto {
  readonly name: string;
  readonly arity: number;
  readonly hasParens: boolean;
  readonly localCount: number;
  readonly chunk: Chunk;
  readonly upvalues: readonly UpvalueDesc[];
}

export interface QStruct {
  readonly name: string;
  readonly traits: Set<string>;
  readonly methods: Map<string, QValue>;
  readonly staticFields: Map<string, QValue>;
  readonly staticMethods: Map<string, QValue>;
  fieldInit?: FunctionProto;
}

export interface QEnum {
  readonly name: string;
  readonly traits: Set<string>;
  readonly methods: Map<string, QValue>;
  readonly staticFields: Map<string, QValue>;
  readonly staticMethods: Map<string, QValue>;
}

export interface QDeque {
  buf: (QValue | undefined)[];
  head: number;
  size: number;
}

export type NativeFn = (args: readonly QValue[], loc: SourceLoc) => QValue;

export type QValue =
  | { readonly kind: "Int"; readonly value: number }
  | { readonly kind: "BigInt"; readonly value: bigint }
  | { readonly kind: "Float"; readonly value: number }
  | { readonly kind: "Double"; readonly value: number }
  | { readonly kind: "Complex"; readonly re: number; readonly im: number }
  | { readonly kind: "Boolean"; readonly value: boolean }
  | { readonly kind: "String"; readonly value: string }
  | { readonly kind: "None" }
  | { readonly kind: "Void" }
  | { readonly kind: "Tuple"; readonly elements: QValue[] }
  | { readonly kind: "Vector"; readonly data: QValue[]; readonly elemKind?: "Int" | "BigInt" | "Float" | "Double" | "Complex" }
  | { readonly kind: "Matrix"; readonly rows: number; readonly cols: number; readonly data: QValue[] }
  | { readonly kind: "List"; readonly elements: QValue[]; readonly elemKind?: "Int" | "BigInt" | "Float" | "Double" | "Complex" }
  | { readonly kind: "Set"; readonly elements: Map<string, QValue> }
  | { readonly kind: "Map"; readonly entries: Map<string, { key: QValue; value: QValue }> }
  | { readonly kind: "Deque"; readonly deque: QDeque }
  | { readonly kind: "Heap"; readonly elements: QValue[] }
  | { readonly kind: "Iterator"; readonly items: readonly QValue[]; index: number }
  | { readonly kind: "RangeIterator"; readonly state: RangeIteratorState }
  | { readonly kind: "Function"; readonly proto: FunctionProto; readonly upvalues: Upvalue[] }
  | { readonly kind: "InoutBox"; value: QValue }
  | { readonly kind: "NativeFunc"; readonly name: string; readonly fn: NativeFn }
  | { readonly kind: "BoundMethod"; readonly receiver: QValue; readonly method: QValue }
  | { readonly kind: "Struct"; readonly struct: QStruct }
  | { readonly kind: "Trait"; readonly name: string }
  | { readonly kind: "Enum"; readonly enumType: QEnum }
  | { readonly kind: "EnumValue"; readonly enumType: QEnum; readonly variant: string; readonly fields: Map<string, QValue> }
  | { readonly kind: "Instance"; readonly struct: QStruct; readonly fields: Map<string, QValue> };

export const V = {
  int: (value: number): QValue => ({ kind: "Int", value: Math.trunc(value) }),
  bigint: (value: bigint): QValue => ({ kind: "BigInt", value }),
  float: (value: number): QValue => ({ kind: "Float", value: Math.fround(value) }),
  double: (value: number): QValue => ({ kind: "Double", value }),
  complex: (re: number, im: number): QValue => ({ kind: "Complex", re, im }),
  bool: (value: boolean): QValue => ({ kind: "Boolean", value }),
  str: (value: string): QValue => ({ kind: "String", value }),
  none: { kind: "None" } as const satisfies QValue,
  void: { kind: "Void" } as const satisfies QValue,
}
