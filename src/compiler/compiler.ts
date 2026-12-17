import { Expr, Stmt, TypeNode, AssignTarget, Pattern, DestructTarget } from "../core/ast.js";
import { Token, TokenType } from "../core/token.js";
import { Chunk, NO_LOC, NumericTag, OpCode, SourceLoc } from "../vm/bytecode.js";
import { FunctionProto, UpvalueDesc, V } from "../vm/value.js";
import { Type, NumericPrimitiveName } from "../core/types.js";
import { BUILTIN_MODULES } from "../core/builtins.js";
import { ResolvedOperator } from "../core/typechecker.js";

function locOf(token?: Token): SourceLoc {
  return token ? { line: token.line, column: token.column } : NO_LOC;
}

function numericTagOf(typeNode?: TypeNode): NumericTag | undefined {
  if (!typeNode || typeNode.kind !== "NamedType") return undefined;
  switch (typeNode.name.type) {
    case TokenType.TYPE_INT: return NumericTag.Int;
    case TokenType.TYPE_BIGINT: return NumericTag.BigInt;
    case TokenType.TYPE_FLOAT: return NumericTag.Float;
    case TokenType.TYPE_DOUBLE: return NumericTag.Double;
    case TokenType.TYPE_COMPLEX: return NumericTag.Complex;
    case TokenType.TYPE_VECTOR:
    case TokenType.TYPE_MATRIX: {
      const params = typeNode.typeParams ?? [];
      return params.length === 0 ? NumericTag.Double : numericTagOf(params[0]);
    }
    default: return undefined;
  }
}

function numericTagFromType(type?: Type): NumericTag | undefined {
  if (!type) return undefined;
  const unwrapped = type.kind === "Optional" ? type.inner : type;
  if (unwrapped.kind === "Primitive") {
    switch (unwrapped.name) {
      case "Int": return NumericTag.Int;
      case "BigInt": return NumericTag.BigInt;
      case "Float": return NumericTag.Float;
      case "Double": return NumericTag.Double;
      case "Complex": return NumericTag.Complex;
    }
  }
  if (unwrapped.kind === "Vector" || unwrapped.kind === "Matrix") {
    return numericTagFromType(unwrapped.element);
  }
  return undefined;
}

function numericTagFromName(name: NumericPrimitiveName): NumericTag {
  switch (name) {
    case "Int": return NumericTag.Int;
    case "BigInt": return NumericTag.BigInt;
    case "Float": return NumericTag.Float;
    case "Double": return NumericTag.Double;
    case "Complex": return NumericTag.Complex;
  }
}

function listElemNumericTag(type?: Type): NumericTag | undefined {
  if (!type) return undefined;
  const unwrapped = type.kind === "Optional" ? type.inner : type;
  return unwrapped.kind === "List" ? numericTagFromType(unwrapped.element) : undefined;
}

interface Local {
  readonly name: string;
  readonly slot: number;
  readonly depth: number;
  readonly numericTag?: NumericTag;
}

interface LoopCompileCtx {
  readonly startOffset: number;
  readonly operandDepth: number;
  readonly handlerDepth: number;
  readonly bareBreakJumps: number[];
  readonly valueBreakJumps: number[];
  resultSlot?: number;
}

interface FinallyCompileCtx {
  readonly finallyBlock: Expr;
  readonly loopDepth: number;
  readonly handlerDepthBefore: number;
}

export interface CompileContext {
  readonly exprTypes?: ReadonlyMap<Expr, Type>;
  readonly modules?: ReadonlyMap<string, readonly Stmt[]>;
  readonly resolvedNames?: ReadonlyMap<Stmt | Expr, string>;
  readonly coercions?: ReadonlyMap<Expr, NumericPrimitiveName>;
  readonly structTraits?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly resolvedOperators?: ReadonlyMap<Expr, ResolvedOperator>;
}

export class Compiler {
  private readonly chunk = new Chunk();
  private readonly locals: Local[] = [];
  private readonly upvalues: UpvalueDesc[] = [];
  private readonly globalNumericTags = new Map<string, NumericTag>();
  private readonly enumVariantFields = new Map<string, Map<string, readonly string[]>>();
  private readonly loopStack: LoopCompileCtx[] = [];
  private readonly finallyStack: FinallyCompileCtx[] = [];
  private handlerDepth = 0;
  private readonly root: Compiler;

  private exprTypes?: ReadonlyMap<Expr, Type>;
  private resolvedNames?: ReadonlyMap<Stmt | Expr, string>;
  private resolvedOperators?: ReadonlyMap<Expr, ResolvedOperator>;
  private scopeDepth: number;
  private nextLocalSlot = 0;
  private operandDepth = 0;
  private coercions?: ReadonlyMap<Expr, NumericPrimitiveName>;

  constructor(
    private readonly enclosing?: Compiler,
    private readonly returnNumericTag?: NumericTag,
  ) {
    this.root = enclosing ? enclosing.root : this;
    this.scopeDepth = enclosing ? 1 : 0;
  }

  private preEvalTargetIndexes(expr: Expr, indexSlots: Map<Expr, number>, loc: SourceLoc): void {
    if (expr.kind === "Grouping") {
      this.preEvalTargetIndexes(expr.expr, indexSlots, loc);
    } else if (expr.kind === "MemberAccess") {
      this.preEvalTargetIndexes(expr.object, indexSlots, loc);
    } else if (expr.kind === "Index") {
      this.preEvalTargetIndexes(expr.object, indexSlots, loc);
      for (const idx of expr.indexes) {
        const slot = this.allocTempSlot();
        this.compileExpr(idx);
        this.chunk.emitOpU16(OpCode.SET_LOCAL, slot, loc);
        this.chunk.emitOp(OpCode.POP, loc);
        this.operandDepth--;
        indexSlots.set(idx, slot);
      }
    }
  }

  private emitTargetRead(expr: Expr, indexSlots: Map<Expr, number>): void {
    if (expr.kind === "Grouping") {
      this.emitTargetRead(expr.expr, indexSlots);
      return;
    }
    if (expr.kind === "MemberAccess") {
      this.emitTargetRead(expr.object, indexSlots);
      const propKey = this.root.resolvedNames?.get(expr) ?? expr.name.lexeme;
      const nameIdx = this.chunk.addConstant(V.str(propKey));
      this.chunk.emitOpU16(OpCode.GET_PROP, nameIdx, locOf(expr.name));
      return;
    }
    if (expr.kind === "Index") {
      this.emitTargetRead(expr.object, indexSlots);
      for (const idx of expr.indexes) {
        const slot = indexSlots.get(idx);
        if (slot !== undefined) {
          this.chunk.emitOpU16(OpCode.GET_LOCAL, slot, locOf(expr.token));
        } else {
          this.compileExpr(idx);
        }
      }
      this.chunk.emitOpU8(OpCode.INDEX_GET, expr.indexes.length, locOf(expr.token));
      return;
    }
    this.compileExpr(expr);
  }

  private emitTargetWriteBack(
    target: AssignTarget,
    boxSlot: number,
    indexSlots: Map<Expr, number>,
    loc: SourceLoc
  ): void {
    if (target.kind === "Identifier") {
      this.chunk.emitOpU16(OpCode.GET_LOCAL, boxSlot, loc);
      const local = this.resolveLocal(target.name);
      if (local) {
        this.chunk.emitOpU16(OpCode.SET_LOCAL, local.slot, loc);
      } else {
        const upvalue = this.resolveUpvalue(target.name);
        if (upvalue) {
          this.chunk.emitOpU16(OpCode.SET_UPVALUE, upvalue.index, loc);
        } else {
          const nameIdx = this.chunk.addConstant(V.str(target.name));
          this.chunk.emitOpU16(OpCode.SET_GLOBAL, nameIdx, loc);
        }
      }
      this.chunk.emitOp(OpCode.POP, loc);
      return;
    }

    if (target.kind === "MemberAccess") {
      this.emitTargetRead(target.object, indexSlots);
      this.chunk.emitOpU16(OpCode.GET_LOCAL, boxSlot, loc);
      const propKey = this.root.resolvedNames?.get(target) ?? target.name.lexeme;
      const nameIdx = this.chunk.addConstant(V.str(propKey));
      this.chunk.emitOpU16(OpCode.SET_PROP, nameIdx, loc);
      this.chunk.emitOp(OpCode.POP, loc);
      return;
    }

    // Index
    this.emitTargetRead(target.object, indexSlots);
    for (const idx of target.indexes) {
      this.chunk.emitOpU16(OpCode.GET_LOCAL, indexSlots.get(idx)!, loc);
    }
    this.chunk.emitOpU16(OpCode.GET_LOCAL, boxSlot, loc);
    this.chunk.emitOpU8(OpCode.INDEX_SET, target.indexes.length, loc);
    this.chunk.emitOp(OpCode.POP, loc);
  }

  private emitOperatorCallee(opCall: ResolvedOperator, loc: SourceLoc): void {
    const ownerIdx = this.chunk.addConstant(V.str(opCall.ownerName));
    const methodIdx = this.chunk.addConstant(V.str(opCall.mangledName));
    this.chunk.emitOpU16(OpCode.GET_GLOBAL, ownerIdx, loc);
    this.chunk.emitOpU16(OpCode.GET_PROP, methodIdx, loc);
  }

  private compileDestructBind(
    target: DestructTarget,
    valSlot: number,
    isGlobalScope: boolean,
    baseDepth: number
  ): void {
    switch (target.kind) {
      case "DestructWildcard":
        return;

      case "DestructIdent": {
        const loc = locOf(target.name);
        this.chunk.emitOpU16(OpCode.GET_LOCAL, valSlot, loc);
        if (isGlobalScope) {
          const nameIdx = this.chunk.addConstant(V.str(target.name.lexeme));
          this.chunk.emitOpU16(OpCode.DEFINE_GLOBAL, nameIdx, loc);
        } else {
          const slot = this.declareLocal(target.name.lexeme);
          this.chunk.emitOpU16(OpCode.SET_LOCAL, slot, loc);
          this.chunk.emitOp(OpCode.POP, loc);
        }
        this.operandDepth = baseDepth;
        return;
      }

      case "DestructTuple": {
        for (let i = 0; i < target.elements.length; i++) {
          const sub = target.elements[i];
          if (sub.kind === "DestructWildcard") continue;
          const loc = locOf(target.token);
          const elSlot = this.allocTempSlot();
          const idxConst = this.chunk.addConstant(V.str(String(i)));
          this.chunk.emitOpU16(OpCode.GET_LOCAL, valSlot, loc);
          this.chunk.emitOpU16(OpCode.GET_PROP, idxConst, loc);
          this.chunk.emitOpU16(OpCode.SET_LOCAL, elSlot, loc);
          this.chunk.emitOp(OpCode.POP, loc);
          this.operandDepth = baseDepth;
          this.compileDestructBind(sub, elSlot, isGlobalScope, baseDepth);
        }
        return;
      }
    }
  }

  public compileProgram(
    stmts: readonly Stmt[],
    returnLastExpr = false,
    ctx: CompileContext = {}
  ): FunctionProto {
    this.exprTypes = ctx.exprTypes;
    this.resolvedNames = ctx.resolvedNames;
    this.coercions = ctx.coercions;
    this.resolvedOperators = ctx.resolvedOperators;

    const importedGroups = ctx.modules ? [...ctx.modules.values()] : [];
    const allGroups: readonly (readonly Stmt[])[] = [...importedGroups, stmts];

    const emittedBuiltins = new Set<string>();
    for (const group of allGroups) {
      for (const stmt of group) {
        if (stmt.kind !== "ImportDecl") continue;
        const path = stmt.path.lexeme.slice(1, -1);
        if (BUILTIN_MODULES.has(path) && !emittedBuiltins.has(path)) {
          emittedBuiltins.add(path);
          const nameIdx = this.chunk.addConstant(V.str(path));
          this.chunk.emitOpU16(OpCode.IMPORT_BUILTIN, nameIdx, locOf(stmt.path));
        }
      }
    }

    for (const group of allGroups) {
      for (const stmt of group) {
        if (stmt.kind === "VarDecl") {
          const tag = numericTagOf(stmt.typeAnnotation);
          if (tag !== undefined) {
            this.globalNumericTags.set(stmt.name.lexeme, tag);
          }
        }
      }
    }

    for (const group of allGroups) {
      for (const stmt of group) {
        if (stmt.kind !== "TraitDecl") continue;
        const loc = locOf(stmt.identifier);
        const nameIdx = this.chunk.addConstant(V.str(stmt.identifier.lexeme));
        this.chunk.emitOpU16(OpCode.TRAIT, nameIdx, loc);
        this.chunk.emitOpU16(OpCode.DEFINE_GLOBAL, nameIdx, loc);
      }
    }

    for (const group of allGroups) {
      for (const stmt of group) {
        if (stmt.kind !== "StructDecl") continue;
        const loc = locOf(stmt.identifier);
        const nameIdx = this.chunk.addConstant(V.str(stmt.identifier.lexeme));
        this.chunk.emitOpU16(OpCode.STRUCT, nameIdx, loc);
        this.chunk.emitOpU16(OpCode.DEFINE_GLOBAL, nameIdx, loc);
      }
    }

    for (const group of allGroups) {
      for (const stmt of group) {
        if (stmt.kind !== "EnumDecl") continue;
        const loc = locOf(stmt.identifier);
        const enName = stmt.identifier.lexeme;
        const nameIdx = this.chunk.addConstant(V.str(enName));
        this.chunk.emitOpU16(OpCode.ENUM, nameIdx, loc);
        this.chunk.emitOpU16(OpCode.DEFINE_GLOBAL, nameIdx, loc);

        const variantMap = new Map<string, readonly string[]>();
        for (const v of stmt.variants) {
          variantMap.set(v.name.lexeme, v.fields.map((f) => f.name.lexeme));
        }
        this.enumVariantFields.set(enName, variantMap);
      }
    }

    for (const group of allGroups) {
      for (const stmt of group) {
        if (stmt.kind !== "StructDecl") continue;
        const stLoc = locOf(stmt.identifier);
        const stName = stmt.identifier.lexeme;
        const stNameIdx = this.chunk.addConstant(V.str(stName));
        this.chunk.emitOpU16(OpCode.GET_GLOBAL, stNameIdx, stLoc);

        const traitsToAttach =
          ctx.structTraits?.get(stName) ?? new Set(stmt.traits.map((t) => t.lexeme));
        for (const traitName of traitsToAttach) {
          const tIdx = this.chunk.addConstant(V.str(traitName));
          this.chunk.emitOpU16(OpCode.ATTACH_TRAIT, tIdx, stLoc);
        }

        const fieldInitProto = this.compileFieldInitProto(stmt);
        if (fieldInitProto) {
          const protoIdx = this.chunk.addConstant({
            kind: "Function",
            proto: fieldInitProto,
            upvalues: [],
          });
          this.chunk.emitOpU16(OpCode.FIELD_INIT, protoIdx, stLoc);
        }

        for (const member of stmt.members) {
          if (member.kind !== "FuncDecl") continue;
          const mLoc = locOf(member.identifier);
          const mProto = this.compileFunctionProto(member, !member.isStatic, stName);
          const mProtoIdx = this.chunk.addConstant({
            kind: "Function",
            proto: mProto,
            upvalues: [],
          });
          this.chunk.emitOpU16(OpCode.CLOSURE, mProtoIdx, mLoc);
          const mKey = this.root.resolvedNames?.get(member) ?? member.identifier.lexeme;
          const mNameIdx = this.chunk.addConstant(V.str(mKey));
          this.chunk.emitOpU16(member.isStatic ? OpCode.STATIC_METHOD : OpCode.METHOD, mNameIdx, mLoc);
        }

        this.chunk.emitOp(OpCode.POP, stLoc);
      }
    }

    for (const group of allGroups) {
      for (const stmt of group) {
        if (stmt.kind !== "EnumDecl") continue;
        const enLoc = locOf(stmt.identifier);
        const enName = stmt.identifier.lexeme;
        const enNameIdx = this.chunk.addConstant(V.str(enName));
        this.chunk.emitOpU16(OpCode.GET_GLOBAL, enNameIdx, enLoc);

        const traitsToAttach =
          ctx.structTraits?.get(enName) ?? new Set(stmt.traits.map((t) => t.lexeme));
        for (const traitName of traitsToAttach) {
          const tIdx = this.chunk.addConstant(V.str(traitName));
          this.chunk.emitOpU16(OpCode.ATTACH_TRAIT, tIdx, enLoc);
        }

        // Pre-instantiate unit variants as static fields
        for (const v of stmt.variants) {
          if (v.hasFields) continue;
          const vLoc = locOf(v.name);
          const vIdx = this.chunk.addConstant(V.str(v.name.lexeme));
          this.chunk.emitOp(OpCode.DUP, vLoc);
          this.chunk.emitOp(OpCode.DUP, vLoc);
          this.chunk.emitOpU16U8(OpCode.BUILD_ENUM, vIdx, 0, vLoc);
          this.chunk.emitOpU16(OpCode.SET_PROP, vIdx, vLoc);
          this.chunk.emitOp(OpCode.POP, vLoc);
        }

        // Attach instance and static methods
        for (const member of stmt.members) {
          if (member.kind !== "FuncDecl") continue;
          const mLoc = locOf(member.identifier);
          const mProto = this.compileFunctionProto(member, !member.isStatic, enName);
          const mProtoIdx = this.chunk.addConstant({
            kind: "Function",
            proto: mProto,
            upvalues: [],
          });
          this.chunk.emitOpU16(OpCode.CLOSURE, mProtoIdx, mLoc);
          const mKey = this.root.resolvedNames?.get(member) ?? member.identifier.lexeme;
          const mNameIdx = this.chunk.addConstant(V.str(mKey));
          this.chunk.emitOpU16(member.isStatic ? OpCode.STATIC_METHOD : OpCode.METHOD, mNameIdx, mLoc);
        }

        this.chunk.emitOp(OpCode.POP, enLoc);
      }
    }

    for (const group of allGroups) {
      for (const stmt of group) {
        if (stmt.kind !== "FuncDecl") continue;
        const fnLoc = locOf(stmt.identifier);
        const proto = this.compileFunctionProto(stmt);
        const protoIdx = this.chunk.addConstant({ kind: "Function", proto, upvalues: [] });
        this.chunk.emitOpU16(OpCode.CLOSURE, protoIdx, fnLoc);
        const fnKey = this.root.resolvedNames?.get(stmt) ?? stmt.identifier.lexeme;
        const nameIdx = this.chunk.addConstant(V.str(fnKey));
        this.chunk.emitOpU16(OpCode.DEFINE_GLOBAL, nameIdx, fnLoc);
      }
    }

    for (const group of allGroups) {
      for (const stmt of group) {
        if (stmt.kind !== "StructDecl" && stmt.kind !== "EnumDecl") continue;
        const stNameIdx = this.chunk.addConstant(V.str(stmt.identifier.lexeme));
        for (const member of stmt.members) {
          if (member.kind !== "VarDecl" || !member.isStatic || !member.initializer) continue;
          const loc = locOf(member.name);
          this.chunk.emitOpU16(OpCode.GET_GLOBAL, stNameIdx, loc);
          this.operandDepth = 1;
          this.compileExpr(member.initializer);
          this.emitNumericCast(numericTagOf(member.typeAnnotation), loc);
          const fieldIdx = this.chunk.addConstant(V.str(member.name.lexeme));
          this.chunk.emitOpU16(OpCode.SET_PROP, fieldIdx, loc);
          this.chunk.emitOp(OpCode.POP, loc);
          this.operandDepth = 0;
        }
      }
    }

    const isRuntimeStmt = (s: Stmt) =>
      s.kind !== "ImportDecl" && s.kind !== "StructDecl" && s.kind !== "TraitDecl" && s.kind !== "EnumDecl" && s.kind !== "FuncDecl";

    for (const group of importedGroups) {
      for (const stmt of group) {
        if (isRuntimeStmt(stmt)) this.compileStmt(stmt);
      }
    }

    const mainRuntimeStmts = stmts.filter(isRuntimeStmt);
    for (let i = 0; i < mainRuntimeStmts.length; i++) {
      const stmt = mainRuntimeStmts[i];
      const isLast = i === mainRuntimeStmts.length - 1;

      if (returnLastExpr && isLast && stmt.kind === "ExprStmt") {
        this.compileExpr(stmt.expr);
        this.chunk.emitOp(OpCode.RETURN, NO_LOC);
        return this.finishProto("<repl>");
      }

      this.compileStmt(stmt);
    }

    this.chunk.emitOp(OpCode.VOID, NO_LOC);
    this.chunk.emitOp(OpCode.RETURN, NO_LOC);
    return this.finishProto(returnLastExpr ? "<repl>" : "<script>");
  }

  private finishProto(name: string): FunctionProto {
    return {
      name,
      arity: 0,
      hasParens: true,
      localCount: this.nextLocalSlot,
      chunk: this.chunk,
      upvalues: this.upvalues,
    };
  }

  private compileFunctionProto(
    stmt: Extract<Stmt, { kind: "FuncDecl" }>,
    isMethod = false,
    className?: string,
  ): FunctionProto {
    const child = new Compiler(this, numericTagOf(stmt.returnType));
    const fnLoc = locOf(stmt.identifier);

    if (isMethod) {
      child.declareLocal("this");
    }

    for (const param of stmt.params) {
      const tag = numericTagOf(param.typeAnnotation);
      child.declareLocal(param.name.lexeme, tag);
    }

    child.compileExpr(stmt.body);
    child.emitNumericCast(child.returnNumericTag, fnLoc);
    child.chunk.emitOp(OpCode.RETURN, fnLoc);

    return {
      name: className ? `${className}.${stmt.identifier.lexeme}` : stmt.identifier.lexeme,
      arity: stmt.params.length,
      hasParens: stmt.hasParens ?? true,
      localCount: child.nextLocalSlot,
      chunk: child.chunk,
      upvalues: child.upvalues,
    };
  }

  private compileLambdaProto(
    expr: Extract<Expr, { kind: "Lambda" }>
  ): FunctionProto {
    const fnType = this.root.exprTypes?.get(expr);
    const returnTag =
      fnType?.kind === "Function"
        ? numericTagFromType(fnType.returnType)
        : numericTagOf(expr.returnType);
    const child = new Compiler(this, returnTag);
    const loc = locOf(expr.token);

    expr.params.forEach((param, i) => {
      const paramType = fnType?.kind === "Function" ? fnType.params[i] : undefined;
      const tag = numericTagFromType(paramType) ?? numericTagOf(param.typeAnnotation);
      const localName = param.name.type === TokenType.UNDERLINE ? "" : param.name.lexeme;
      child.declareLocal(localName, tag);
    });

    child.compileExpr(expr.body);
    child.emitNumericCast(child.returnNumericTag, loc);
    child.chunk.emitOp(OpCode.RETURN, loc);

    return {
      name: "<lambda>",
      arity: expr.params.length,
      hasParens: true,
      localCount: child.nextLocalSlot,
      chunk: child.chunk,
      upvalues: child.upvalues,
    };
  }

  private compileFieldInitProto(
    stmt: Extract<Stmt, { kind: "StructDecl" }>
  ): FunctionProto | undefined {
    const fields = stmt.members.filter(
      (m): m is Extract<Stmt, { kind: "VarDecl" }> =>
        m.kind === "VarDecl" &&
        !m.isStatic &&
        (m.initializer !== undefined || Boolean(m.typeAnnotation?.optional))
    );
    if (fields.length === 0) return undefined;

    const child = new Compiler(this);
    child.declareLocal("this");

    for (const field of fields) {
      const loc = locOf(field.name);
      child.chunk.emitOpU16(OpCode.GET_LOCAL, 0, loc);
      child.operandDepth = 1;
      if (field.initializer) {
        child.compileExpr(field.initializer);
        child.emitNumericCast(numericTagOf(field.typeAnnotation), loc);
      } else {
        child.chunk.emitOp(OpCode.NONE, loc);
      }
      const nameIdx = child.chunk.addConstant(V.str(field.name.lexeme));
      child.chunk.emitOpU16(OpCode.SET_PROP, nameIdx, loc);
      child.chunk.emitOp(OpCode.POP, loc);
      child.operandDepth = 0;
    }

    const stLoc = locOf(stmt.identifier);
    child.chunk.emitOp(OpCode.VOID, stLoc);
    child.chunk.emitOp(OpCode.RETURN, stLoc);

    return {
      name: `${stmt.identifier.lexeme}.<fieldInit>`,
      arity: 0,
      hasParens: true,
      localCount: child.nextLocalSlot,
      chunk: child.chunk,
      upvalues: child.upvalues,
    };
  }

  private beginScope(): void {
    this.scopeDepth++;
  }

  private endScope(): void {
    while (
      this.locals.length > 0 &&
      this.locals[this.locals.length - 1].depth === this.scopeDepth
    ) {
      this.locals.pop();
    }
    this.scopeDepth--;
  }

  private declareLocal(name: string, numericTag?: NumericTag): number {
    const slot = this.nextLocalSlot++;
    this.locals.push({ name, slot, depth: this.scopeDepth, numericTag });
    return slot;
  }

  private allocTempSlot(): number {
    return this.nextLocalSlot++;
  }

  private resolveLocal(name: string): Local | undefined {
    for (let i = this.locals.length - 1; i >= 0; i--) {
      if (this.locals[i].name === name) return this.locals[i];
    }
    return undefined;
  }

  private addUpvalue(isLocal: boolean, index: number): number {
    for (let i = 0; i < this.upvalues.length; i++) {
      if (this.upvalues[i].isLocal === isLocal && this.upvalues[i].index === index) {
        return i;
      }
    }
    const idx = this.upvalues.length;
    this.upvalues.push({ isLocal, index });
    return idx;
  }

  private resolveUpvalue(name: string): { index: number; numericTag?: NumericTag } | undefined {
    if (!this.enclosing) return undefined;

    const local = this.enclosing.resolveLocal(name);
    if (local) {
      return {
        index: this.addUpvalue(true, local.slot),
        numericTag: local.numericTag,
      };
    }

    const parentUp = this.enclosing.resolveUpvalue(name);
    if (parentUp) {
      return {
        index: this.addUpvalue(false, parentUp.index),
        numericTag: parentUp.numericTag,
      };
    }

    return undefined;
  }

  private emitNumericCast(tag: NumericTag | undefined, loc: SourceLoc): void {
    if (this.root.coercions) return;
    if (tag !== undefined && tag !== NumericTag.Int) {
      this.chunk.emitOpU8(OpCode.CAST_NUM, tag, loc);
    }
  }

  private emitUnwindTo(targetLoopDepth: number, targetHandlerDepth: number, loc: SourceLoc): void {
    let curHandlers = this.handlerDepth;

    const toRun: FinallyCompileCtx[] = [];
    for (let i = this.finallyStack.length - 1; i >= 0; i--) {
      if (this.finallyStack[i].loopDepth >= targetLoopDepth) {
        toRun.push(this.finallyStack[i]);
      } else {
        break;
      }
    }

    const savedFinallyStack = [...this.finallyStack];
    const savedHandlerDepth = this.handlerDepth;

    try {
      for (const fin of toRun) {
        while (curHandlers > fin.handlerDepthBefore) {
          this.chunk.emitOp(OpCode.POP_HANDLER, loc);
          curHandlers--;
        }
        const idx = this.finallyStack.lastIndexOf(fin);
        if (idx >= 0) this.finallyStack.splice(idx);
        this.handlerDepth = curHandlers;
        this.compileExpr(fin.finallyBlock);
        this.chunk.emitOp(OpCode.POP, loc);
        this.operandDepth--;
      }

      while (curHandlers > targetHandlerDepth) {
        this.chunk.emitOp(OpCode.POP_HANDLER, loc);
        curHandlers--;
      }
    } finally {
      this.finallyStack.length = 0;
      this.finallyStack.push(...savedFinallyStack);
      this.handlerDepth = savedHandlerDepth;
    }
  }

  private emitPopTemporaries(count: number, loc: SourceLoc): void {
    for (let i = 0; i < count; i++) {
      this.chunk.emitOp(OpCode.POP, loc);
    }
  }

  public compileStmt(stmt: Stmt): void {
    const depthBefore = this.operandDepth;
    this.emitStmt(stmt);
    this.operandDepth = depthBefore;
  }

  public emitStmt(stmt: Stmt): void {
    switch (stmt.kind) {
      case "ImportDecl": {
        const path = stmt.path.lexeme.slice(1, -1);
        const nameIdx = this.chunk.addConstant(V.str(path));
        this.chunk.emitOpU16(OpCode.IMPORT_BUILTIN, nameIdx, locOf(stmt.path));
        return;
      }

      case "VarDecl": {
        const loc = locOf(stmt.name);
        const tag = numericTagOf(stmt.typeAnnotation);
        this.compileExpr(stmt.initializer!);
        this.emitNumericCast(tag, loc);

        if (this.scopeDepth > 0) {
          const slot = this.declareLocal(stmt.name.lexeme, tag);
          this.chunk.emitOpU16(OpCode.SET_LOCAL, slot, loc);
          this.chunk.emitOp(OpCode.POP, loc);
        } else {
          if (tag !== undefined) {
            this.globalNumericTags.set(stmt.name.lexeme, tag);
          }
          const nameIdx = this.chunk.addConstant(V.str(stmt.name.lexeme));
          this.chunk.emitOpU16(OpCode.DEFINE_GLOBAL, nameIdx, loc);
        }

        return;
      }

      case "DestructDecl": {
        const loc = locOf(stmt.token);
        const baseDepth = this.operandDepth;
        const tempSlot = this.allocTempSlot();
        this.compileExpr(stmt.initializer);
        this.chunk.emitOpU16(OpCode.SET_LOCAL, tempSlot, loc);
        this.chunk.emitOp(OpCode.POP, loc);
        this.operandDepth = baseDepth;
        this.compileDestructBind(stmt.target, tempSlot, this.scopeDepth === 0, baseDepth);
        return;
      }

      case "ExprStmt": {
        this.compileExpr(stmt.expr);
        this.chunk.emitOp(OpCode.POP, NO_LOC);
        return;
      }

      case "ThrowStmt": {
        const loc = locOf(stmt.token);
        this.compileExpr(stmt.value);
        this.chunk.emitOp(OpCode.THROW, loc);
        return;
      }

      case "ReturnStmt": {
        const loc = locOf(stmt.token);
        if (this.finallyStack.length > 0 || this.handlerDepth > 0) {
          let retSlot: number | undefined;
          if (stmt.returned) {
            retSlot = this.allocTempSlot();
            this.compileExpr(stmt.returned);
            this.emitNumericCast(this.returnNumericTag, loc);
            this.chunk.emitOpU16(OpCode.SET_LOCAL, retSlot, loc);
            this.chunk.emitOp(OpCode.POP, loc);
            this.operandDepth--;
          }
          this.emitUnwindTo(0, 0, loc);
          if (retSlot !== undefined) {
            this.chunk.emitOpU16(OpCode.GET_LOCAL, retSlot, loc);
          } else {
            this.chunk.emitOp(OpCode.VOID, loc);
          }
          this.chunk.emitOp(OpCode.RETURN, loc);
          return;
        }
        if (stmt.returned) {
          this.compileExpr(stmt.returned);
          this.emitNumericCast(this.returnNumericTag, loc);
        } else {
          this.chunk.emitOp(OpCode.VOID, loc);
        }
        this.chunk.emitOp(OpCode.RETURN, loc);
        return;
      }

      case "ContinueStmt": {
        const loop = this.loopStack[this.loopStack.length - 1];
        if (!loop) throw new Error("Compiler error: 'continue' outside loop.");
        const loc = locOf(stmt.token);
        this.emitUnwindTo(this.loopStack.length, loop.handlerDepth, loc);
        this.emitPopTemporaries(this.operandDepth - loop.operandDepth, loc);
        this.chunk.emitLoop(loop.startOffset, loc);
        return;
      }

      case "BreakStmt": {
        const loop = this.loopStack[this.loopStack.length - 1];
        if (!loop) throw new Error("Compiler error: 'break' outside loop.");
        const loc = locOf(stmt.token);

        if (stmt.returned) {
          if (loop.resultSlot === undefined) {
            loop.resultSlot = this.allocTempSlot();
          }
          this.compileExpr(stmt.returned);
          this.chunk.emitOpU16(OpCode.SET_LOCAL, loop.resultSlot, loc);
          this.chunk.emitOp(OpCode.POP, loc);
          this.operandDepth--;
          this.emitUnwindTo(this.loopStack.length, loop.handlerDepth, loc);
          this.emitPopTemporaries(this.operandDepth - loop.operandDepth, loc);
          loop.valueBreakJumps.push(this.chunk.emitJump(OpCode.JUMP, loc));
        } else {
          this.emitUnwindTo(this.loopStack.length, loop.handlerDepth, loc);
          this.emitPopTemporaries(this.operandDepth - loop.operandDepth, loc);
          loop.bareBreakJumps.push(this.chunk.emitJump(OpCode.JUMP, loc));
        }
        return;
      }

      default:
        throw new Error(`Statement '${stmt.kind}' is not implemented yet.`);
    }
  }

  private compileExpr(expr: Expr): void {
    const depthBefore = this.operandDepth;
    this.emitExpr(expr);
    const coerceTo = this.root.coercions?.get(expr);
    if (coerceTo && !(expr.kind === "IntLit" && coerceTo === "BigInt")) {
      this.chunk.emitOpU8(OpCode.CAST_NUM, numericTagFromName(coerceTo), NO_LOC);
    }
    this.operandDepth = depthBefore + 1;
  }

  private compilePattern(
    pat: Pattern,
    valSlot: number,
    failJumps: number[],
    baseDepth: number
  ): void {
    const loc = locOf(pat.token);

    switch (pat.kind) {
      case "WildcardPat":
        return;

      case "BindingPat": {
        const slot = this.declareLocal(pat.name.lexeme);
        this.chunk.emitOpU16(OpCode.GET_LOCAL, valSlot, loc);
        this.chunk.emitOpU16(OpCode.SET_LOCAL, slot, loc);
        this.chunk.emitOp(OpCode.POP, loc);
        this.operandDepth = baseDepth;
        return;
      }

      case "LiteralPat": {
        this.chunk.emitOpU16(OpCode.GET_LOCAL, valSlot, loc);
        this.operandDepth = baseDepth + 1;
        this.compileExpr(pat.expr);
        this.chunk.emitOp(OpCode.EQ, loc);
        failJumps.push(this.chunk.emitJump(OpCode.JUMP_IF_FALSE, loc));
        this.operandDepth = baseDepth;
        return;
      }

      case "TypedPat": {
        if (
          pat.typeAnnotation.kind === "NamedType" &&
          pat.typeAnnotation.name.type === TokenType.IDENT
        ) {
          const typeIdx = this.chunk.addConstant(V.str(pat.typeAnnotation.name.lexeme));
          this.chunk.emitOpU16(OpCode.GET_LOCAL, valSlot, loc);
          this.chunk.emitOpU16(OpCode.GET_GLOBAL, typeIdx, loc);
          this.chunk.emitOp(OpCode.IS_INSTANCE, loc);
          failJumps.push(this.chunk.emitJump(OpCode.JUMP_IF_FALSE, loc));
          this.operandDepth = baseDepth;
        }
        if (pat.binding) {
          const slot = this.declareLocal(pat.binding.lexeme);
          this.chunk.emitOpU16(OpCode.GET_LOCAL, valSlot, loc);
          this.chunk.emitOpU16(OpCode.SET_LOCAL, slot, loc);
          this.chunk.emitOp(OpCode.POP, loc);
          this.operandDepth = baseDepth;
        }
        return;
      }

      case "SomePat": {
        this.chunk.emitOpU16(OpCode.GET_LOCAL, valSlot, loc);
        this.chunk.emitOp(OpCode.NONE, loc);
        this.chunk.emitOp(OpCode.NEQ, loc);
        failJumps.push(this.chunk.emitJump(OpCode.JUMP_IF_FALSE, loc));
        this.operandDepth = baseDepth;
        this.compilePattern(pat.inner, valSlot, failJumps, baseDepth);
        return;
      }

      case "StructPat": {
        const typeIdx = this.chunk.addConstant(V.str(pat.typeName.lexeme));
        this.chunk.emitOpU16(OpCode.GET_LOCAL, valSlot, loc);
        this.chunk.emitOpU16(OpCode.GET_GLOBAL, typeIdx, loc);
        this.chunk.emitOp(OpCode.IS_INSTANCE, loc);
        failJumps.push(this.chunk.emitJump(OpCode.JUMP_IF_FALSE, loc));
        this.operandDepth = baseDepth;

        for (const fp of pat.fields) {
          const fLoc = locOf(fp.field);
          const fieldSlot = this.allocTempSlot();
          const propIdx = this.chunk.addConstant(V.str(fp.field.lexeme));
          this.chunk.emitOpU16(OpCode.GET_LOCAL, valSlot, fLoc);
          this.chunk.emitOpU16(OpCode.GET_PROP, propIdx, fLoc);
          this.chunk.emitOpU16(OpCode.SET_LOCAL, fieldSlot, fLoc);
          this.chunk.emitOp(OpCode.POP, fLoc);
          this.operandDepth = baseDepth;
          this.compilePattern(fp.pattern, fieldSlot, failJumps, baseDepth);
        }
        return;
      }

      case "EnumPat": {
        const enumIdx = this.chunk.addConstant(V.str(pat.enumName.lexeme));
        const varIdx = this.chunk.addConstant(V.str(pat.variant.lexeme));
        this.chunk.emitOpU16(OpCode.GET_LOCAL, valSlot, loc);
        this.chunk.emitOpU16(OpCode.GET_GLOBAL, enumIdx, loc);
        this.chunk.emitOpU16(OpCode.IS_VARIANT, varIdx, loc);
        failJumps.push(this.chunk.emitJump(OpCode.JUMP_IF_FALSE, loc));
        this.operandDepth = baseDepth;

        for (const fp of pat.fields) {
          const fLoc = locOf(fp.field);
          const fieldSlot = this.allocTempSlot();
          const fieldIdx = this.chunk.addConstant(V.str(fp.field.lexeme));
          this.chunk.emitOpU16(OpCode.GET_LOCAL, valSlot, fLoc);
          this.chunk.emitOpU16(OpCode.GET_VARIANT_FIELD, fieldIdx, fLoc);
          this.chunk.emitOpU16(OpCode.SET_LOCAL, fieldSlot, fLoc);
          this.chunk.emitOp(OpCode.POP, fLoc);
          this.operandDepth = baseDepth;
          this.compilePattern(fp.pattern, fieldSlot, failJumps, baseDepth);
        }
        return;
      }

      case "TuplePat": {
        for (let i = 0; i < pat.elements.length; i++) {
          const sub = pat.elements[i];
          if (sub.kind === "WildcardPat") continue;
          const fLoc = locOf(sub.token);
          const elSlot = this.allocTempSlot();
          const idxConst = this.chunk.addConstant(V.str(String(i)));
          this.chunk.emitOpU16(OpCode.GET_LOCAL, valSlot, fLoc);
          this.chunk.emitOpU16(OpCode.GET_PROP, idxConst, fLoc);
          this.chunk.emitOpU16(OpCode.SET_LOCAL, elSlot, fLoc);
          this.chunk.emitOp(OpCode.POP, fLoc);
          this.operandDepth = baseDepth;
          this.compilePattern(sub, elSlot, failJumps, baseDepth);
        }
        return;
      }

      case "OrPat": {
        const matchJumps: number[] = [];
        for (let i = 0; i < pat.patterns.length; i++) {
          const isLast = i === pat.patterns.length - 1;
          if (isLast) {
            this.compilePattern(pat.patterns[i], valSlot, failJumps, baseDepth);
          } else {
            const subFails: number[] = [];
            this.compilePattern(pat.patterns[i], valSlot, subFails, baseDepth);
            matchJumps.push(this.chunk.emitJump(OpCode.JUMP, loc));
            for (const sf of subFails) this.chunk.patchJump(sf);
          }
        }
        for (const mj of matchJumps) this.chunk.patchJump(mj);
        this.operandDepth = baseDepth;
        return;
      }
    }
  }

  private emitExpr(expr: Expr): void {
    switch (expr.kind) {
      case "IntLit": {
        const coerceTo = this.root.coercions?.get(expr);
        const exprType = this.root.exprTypes?.get(expr);
        if (
          coerceTo === "BigInt" ||
          (exprType?.kind === "Primitive" && exprType.name === "BigInt") ||
          expr.value < -2147483648n ||
          expr.value > 2147483647n
        ) {
          this.chunk.emitConstant(V.bigint(expr.value), locOf(expr.token));
          return;
        }
        this.chunk.emitConstant(V.int(Number(expr.value)), locOf(expr.token));
        return;
      }

      case "FloatLit": {
        const exprType = this.root.exprTypes?.get(expr);
        if (exprType?.kind === "Primitive" && exprType.name === "Float") {
          this.chunk.emitConstant(V.float(expr.value), locOf(expr.token));
        } else {
          this.chunk.emitConstant(V.double(expr.value), locOf(expr.token));
        }
        return;
      }

      case "ComplexLit":
        this.chunk.emitConstant(V.complex(expr.real, expr.imaginary), locOf(expr.token));
        return;

      case "StringLit":
        this.chunk.emitConstant(V.str(expr.value), locOf(expr.token));
        return;

      case "StringInterp": {
        const loc = locOf(expr.token);
        const baseDepth = this.operandDepth;
        if (expr.parts.length === 0) {
          this.chunk.emitConstant(V.str(""), loc);
          return;
        }
        let startIdx = 0;
        if (expr.parts[0].kind === "StringLit") {
          this.compileExpr(expr.parts[0]);
          startIdx = 1;
        } else {
          this.chunk.emitConstant(V.str(""), loc);
          this.operandDepth = baseDepth + 1;
        }
        for (let i = startIdx; i < expr.parts.length; i++) {
          this.compileExpr(expr.parts[i]);
          this.chunk.emitOp(OpCode.ADD, loc);
          this.operandDepth = baseDepth + 1;
        }
        return;
      }

      case "BooleanLit":
        this.chunk.emitOp(expr.value ? OpCode.TRUE : OpCode.FALSE, locOf(expr.token));
        return;

      case "NoneLit":
        this.chunk.emitOp(OpCode.NONE, locOf(expr.token));
        return;

      case "ListLit": {
        for (const el of expr.elements) this.compileExpr(el);
        this.chunk.emitOpU16(OpCode.BUILD_LIST, expr.elements.length, locOf(expr.token));
        if (expr.elements.length === 0) {
          const tag = listElemNumericTag(this.root.exprTypes?.get(expr));
          if (tag !== undefined) this.chunk.emitOpU8(OpCode.CAST_NUM, tag, locOf(expr.token));
        }
        return;
      }

      case "ListDynamicLit": {
        const loc = locOf(expr.token);
        this.compileExpr(expr.start);
        this.compileExpr(expr.end);
        if (expr.step) this.compileExpr(expr.step);
        const flags = (expr.inclusive ? 1 : 0) | (expr.step ? 2 : 0);
        this.chunk.emitOpU8(OpCode.BUILD_RANGE, flags, loc);
        return;
      }

      case "SetLit": {
        for (const el of expr.elements) this.compileExpr(el);
        this.chunk.emitOpU16(OpCode.BUILD_SET, expr.elements.length, locOf(expr.token));
        return;
      }

      case "MapLit": {
        for (const entry of expr.entries) {
          this.compileExpr(entry.key);
          this.compileExpr(entry.value);
        }
        this.chunk.emitOpU16(OpCode.BUILD_MAP, expr.entries.length, locOf(expr.token));
        return;
      }

      case "VectorLit": {
        for (const el of expr.elements) this.compileExpr(el);
        const loc = locOf(expr.token);
        this.chunk.emitOpU16(OpCode.BUILD_VEC, expr.elements.length, loc);
        if (expr.elements.length === 0) {
          const tag = numericTagFromType(this.root.exprTypes?.get(expr));
          if (tag !== undefined && tag !== NumericTag.Double) {
            this.chunk.emitOpU8(OpCode.CAST_NUM, tag, loc);
          }
        }
        return;
      }

      case "MatrixLit": {
        const loc = locOf(expr.token);
        for (const cell of expr.cells) this.compileExpr(cell);
        this.chunk.emitOp(OpCode.BUILD_MAT, loc);
        this.chunk.emitU16(expr.nbRows, loc);
        this.chunk.emitU16(expr.nbCols, loc);
        return;
      }

      case "Grouping":
        this.compileExpr(expr.expr);
        return;

      case "TupleLit": {
        for (const el of expr.elements) this.compileExpr(el);
        this.chunk.emitOpU16(OpCode.BUILD_TUPLE, expr.elements.length, locOf(expr.token));
        return;
      }

      case "Identifier": {
        const loc = locOf(expr.token);
        const lookupName = this.root.resolvedNames?.get(expr) ?? expr.name;
        const local = this.resolveLocal(lookupName);
        if (local) {
          this.chunk.emitOpU16(OpCode.GET_LOCAL, local.slot, loc);
          return;
        }
        const upvalue = this.resolveUpvalue(lookupName);
        if (upvalue) {
          this.chunk.emitOpU16(OpCode.GET_UPVALUE, upvalue.index, loc);
          return;
        }
        const nameIdx = this.chunk.addConstant(V.str(lookupName));
        this.chunk.emitOpU16(OpCode.GET_GLOBAL, nameIdx, loc);
        return;
      }

      case "Index": {
        const loc = locOf(expr.token);
        if (expr.optional) {
          const baseDepth = this.operandDepth;
          this.compileExpr(expr.object);
          this.chunk.emitOp(OpCode.DUP, loc);
          this.chunk.emitOp(OpCode.NONE, loc);
          this.chunk.emitOp(OpCode.EQ, loc);
          const noneJump = this.chunk.emitJump(OpCode.JUMP_IF_TRUE, loc);
          this.operandDepth = baseDepth + 1;
          for (const idx of expr.indexes) this.compileExpr(idx);
          this.chunk.emitOpU8(OpCode.INDEX_GET, expr.indexes.length, loc);
          const endJump = this.chunk.emitJump(OpCode.JUMP, loc);
          this.chunk.patchJump(noneJump);
          this.chunk.patchJump(endJump);
          this.operandDepth = baseDepth + 1;
          return;
        }
        this.compileExpr(expr.object);
        for (const idx of expr.indexes) this.compileExpr(idx);
        this.chunk.emitOpU8(OpCode.INDEX_GET, expr.indexes.length, loc);
        return;
      }

      case "Slicing": {
        const loc = locOf(expr.token);
        if (expr.optional) {
          const baseDepth = this.operandDepth;
          this.compileExpr(expr.object);
          this.chunk.emitOp(OpCode.DUP, loc);
          this.chunk.emitOp(OpCode.NONE, loc);
          this.chunk.emitOp(OpCode.EQ, loc);
          const noneJump = this.chunk.emitJump(OpCode.JUMP_IF_TRUE, loc);
          this.operandDepth = baseDepth + 1;
          if (expr.start) this.compileExpr(expr.start);
          if (expr.end) this.compileExpr(expr.end);
          const flags = (expr.start ? 1 : 0) | (expr.end ? 2 : 0);
          this.chunk.emitOpU8(OpCode.SLICE, flags, loc);
          const endJump = this.chunk.emitJump(OpCode.JUMP, loc);
          this.chunk.patchJump(noneJump);
          this.chunk.patchJump(endJump);
          this.operandDepth = baseDepth + 1;
          return;
        }
        this.compileExpr(expr.object);
        if (expr.start) this.compileExpr(expr.start);
        if (expr.end) this.compileExpr(expr.end);
        const flags = (expr.start ? 1 : 0) | (expr.end ? 2 : 0);
        this.chunk.emitOpU8(OpCode.SLICE, flags, loc);
        return;
      }

      case "Assign": {
        if (expr.target.kind === "Index") {
          const loc = locOf(expr.token);
          this.compileExpr(expr.target.object);
          for (const idx of expr.target.indexes) {
            this.compileExpr(idx);
          }
          this.compileExpr(expr.value);
          this.chunk.emitOpU8(OpCode.INDEX_SET, expr.target.indexes.length, loc);
          return;
        }
        if (expr.target.kind === "MemberAccess") {
          const loc = locOf(expr.token);
          this.compileExpr(expr.target.object);
          this.compileExpr(expr.value);
          const fieldTag = numericTagFromType(this.root.exprTypes?.get(expr.target));
          this.emitNumericCast(fieldTag, loc);
          const propKey = this.root.resolvedNames?.get(expr.target) ?? expr.target.name.lexeme;
          const nameIdx = this.chunk.addConstant(V.str(propKey));
          this.chunk.emitOpU16(OpCode.SET_PROP, nameIdx, loc);
          return;
        }
        if (expr.target.kind !== "Identifier") {
          throw new Error(`Assignment target '${expr.target.kind}' not implemented yet.`);
        }
        const loc = locOf(expr.token);
        const local = this.resolveLocal(expr.target.name);
        this.compileExpr(expr.value);

        if (local) {
          this.emitNumericCast(local.numericTag, loc);
          this.chunk.emitOpU16(OpCode.SET_LOCAL, local.slot, loc);
          return;
        }
        const upvalue = this.resolveUpvalue(expr.target.name);
        if (upvalue) {
          this.emitNumericCast(upvalue.numericTag, loc);
          this.chunk.emitOpU16(OpCode.SET_UPVALUE, upvalue.index, loc);
          return;
        }
        this.emitNumericCast(this.root.globalNumericTags.get(expr.target.name), loc);
        const nameIdx = this.chunk.addConstant(V.str(expr.target.name));
        this.chunk.emitOpU16(OpCode.SET_GLOBAL, nameIdx, loc);
        return;
      }

      case "CompoundAssign": {
        const loc = locOf(expr.token);
        const baseDepth = this.operandDepth;
        const opCall = this.root.resolvedOperators?.get(expr);

        if (expr.target.kind === "Identifier") {
          const local = this.resolveLocal(expr.target.name);
          const upvalue = local ? undefined : this.resolveUpvalue(expr.target.name);
          const nameIdx = !local && !upvalue ? this.chunk.addConstant(V.str(expr.target.name)) : 0;

          if (opCall) {
            this.emitOperatorCallee(opCall, loc);
            if (local) this.chunk.emitOpU16(OpCode.GET_LOCAL, local.slot, loc);
            else if (upvalue) this.chunk.emitOpU16(OpCode.GET_UPVALUE, upvalue.index, loc);
            else this.chunk.emitOpU16(OpCode.GET_GLOBAL, nameIdx, loc);
            this.operandDepth = baseDepth + 2;
            this.compileExpr(expr.value);
            this.chunk.emitOpU8(OpCode.CALL, 2, loc);
          } else {
            if (local) this.chunk.emitOpU16(OpCode.GET_LOCAL, local.slot, loc);
            else if (upvalue) this.chunk.emitOpU16(OpCode.GET_UPVALUE, upvalue.index, loc);
            else this.chunk.emitOpU16(OpCode.GET_GLOBAL, nameIdx, loc);
            this.operandDepth = baseDepth + 1;
            this.compileExpr(expr.value);
            this.emitBinaryOp(expr.operator);
          }

          if (local) {
            this.emitNumericCast(local.numericTag, loc);
            this.chunk.emitOpU16(OpCode.SET_LOCAL, local.slot, loc);
          } else if (upvalue) {
            this.emitNumericCast(upvalue.numericTag, loc);
            this.chunk.emitOpU16(OpCode.SET_UPVALUE, upvalue.index, loc);
          } else {
            this.emitNumericCast(this.root.globalNumericTags.get(expr.target.name), loc);
            this.chunk.emitOpU16(OpCode.SET_GLOBAL, nameIdx, loc);
          }
          return;
        }

        if (expr.target.kind === "MemberAccess") {
          const propKey = this.root.resolvedNames?.get(expr.target) ?? expr.target.name.lexeme;
          const nameIdx = this.chunk.addConstant(V.str(propKey));
          this.compileExpr(expr.target.object);
          this.chunk.emitOp(OpCode.DUP, loc);
          this.chunk.emitOpU16(OpCode.GET_PROP, nameIdx, loc);

          if (opCall) {
            const oldSlot = this.allocTempSlot();
            this.chunk.emitOpU16(OpCode.SET_LOCAL, oldSlot, loc);
            this.chunk.emitOp(OpCode.POP, loc);
            this.emitOperatorCallee(opCall, loc);
            this.chunk.emitOpU16(OpCode.GET_LOCAL, oldSlot, loc);
            this.operandDepth = baseDepth + 3;
            this.compileExpr(expr.value);
            this.chunk.emitOpU8(OpCode.CALL, 2, loc);
          } else {
            this.operandDepth = baseDepth + 2;
            this.compileExpr(expr.value);
            this.emitBinaryOp(expr.operator);
          }

          const fieldTag = numericTagFromType(this.root.exprTypes?.get(expr.target));
          this.emitNumericCast(fieldTag, loc);
          this.chunk.emitOpU16(OpCode.SET_PROP, nameIdx, loc);
          return;
        }

        const idxCount = expr.target.indexes.length;
        this.compileExpr(expr.target.object);
        for (const idx of expr.target.indexes) {
          this.compileExpr(idx);
        }
        this.chunk.emitOpU8(OpCode.DUP_N, idxCount + 1, loc);
        this.chunk.emitOpU8(OpCode.INDEX_GET, idxCount, loc);

        if (opCall) {
          const oldSlot = this.allocTempSlot();
          this.chunk.emitOpU16(OpCode.SET_LOCAL, oldSlot, loc);
          this.chunk.emitOp(OpCode.POP, loc);
          this.emitOperatorCallee(opCall, loc);
          this.chunk.emitOpU16(OpCode.GET_LOCAL, oldSlot, loc);
          this.operandDepth = baseDepth + idxCount + 3;
          this.compileExpr(expr.value);
          this.chunk.emitOpU8(OpCode.CALL, 2, loc);
        } else {
          this.operandDepth = baseDepth + idxCount + 2;
          this.compileExpr(expr.value);
          this.emitBinaryOp(expr.operator);
        }

        this.chunk.emitOpU8(OpCode.INDEX_SET, idxCount, loc);
        return;
      }

      case "Update": {
        const loc = locOf(expr.operator);
        const mathOp = expr.operator.type === TokenType.PLUS_PLUS ? OpCode.ADD : OpCode.SUB;

        if (expr.target.kind === "Identifier") {
          const local = this.resolveLocal(expr.target.name);
          const upvalue = local ? undefined : this.resolveUpvalue(expr.target.name);
          const nameIdx = !local && !upvalue ? this.chunk.addConstant(V.str(expr.target.name)) : 0;

          if (local) this.chunk.emitOpU16(OpCode.GET_LOCAL, local.slot, loc);
          else if (upvalue) this.chunk.emitOpU16(OpCode.GET_UPVALUE, upvalue.index, loc);
          else this.chunk.emitOpU16(OpCode.GET_GLOBAL, nameIdx, loc);

          if (!expr.prefix) {
            this.chunk.emitOp(OpCode.DUP, loc);
          }
          this.chunk.emitConstant(V.int(1), loc);
          this.chunk.emitOp(mathOp, loc);

          if (local) {
            this.emitNumericCast(local.numericTag, loc);
            this.chunk.emitOpU16(OpCode.SET_LOCAL, local.slot, loc);
          } else if (upvalue) {
            this.emitNumericCast(upvalue.numericTag, loc);
            this.chunk.emitOpU16(OpCode.SET_UPVALUE, upvalue.index, loc);
          } else {
            this.emitNumericCast(this.root.globalNumericTags.get(expr.target.name), loc);
            this.chunk.emitOpU16(OpCode.SET_GLOBAL, nameIdx, loc);
          }

          if (!expr.prefix) {
            this.chunk.emitOp(OpCode.POP, loc);
          }
          return;
        }

        if (expr.target.kind === "MemberAccess") {
          const propKey = this.root.resolvedNames?.get(expr.target) ?? expr.target.name.lexeme;
          const nameIdx = this.chunk.addConstant(V.str(propKey));
          this.compileExpr(expr.target.object);
          this.chunk.emitOp(OpCode.DUP, loc);
          this.chunk.emitOpU16(OpCode.GET_PROP, nameIdx, loc);

          const oldSlot = expr.prefix ? -1 : this.allocTempSlot();
          if (!expr.prefix) {
            this.chunk.emitOpU16(OpCode.SET_LOCAL, oldSlot, loc);
          }
          this.chunk.emitConstant(V.int(1), loc);
          this.chunk.emitOp(mathOp, loc);
          const fieldTag = numericTagFromType(this.root.exprTypes?.get(expr.target));
          this.emitNumericCast(fieldTag, loc);
          this.chunk.emitOpU16(OpCode.SET_PROP, nameIdx, loc);

          if (!expr.prefix) {
            this.chunk.emitOp(OpCode.POP, loc);
            this.chunk.emitOpU16(OpCode.GET_LOCAL, oldSlot, loc);
          }
          return;
        }

        const idxCount = expr.target.indexes.length;
        this.compileExpr(expr.target.object);
        for (const idx of expr.target.indexes) {
          this.compileExpr(idx);
        }
        this.chunk.emitOpU8(OpCode.DUP_N, idxCount + 1, loc);
        this.chunk.emitOpU8(OpCode.INDEX_GET, idxCount, loc);

        const oldSlot = expr.prefix ? -1 : this.allocTempSlot();
        if (!expr.prefix) {
          this.chunk.emitOpU16(OpCode.SET_LOCAL, oldSlot, loc);
        }
        this.chunk.emitConstant(V.int(1), loc);
        this.chunk.emitOp(mathOp, loc);
        this.chunk.emitOpU8(OpCode.INDEX_SET, idxCount, loc);

        if (!expr.prefix) {
          this.chunk.emitOp(OpCode.POP, loc);
          this.chunk.emitOpU16(OpCode.GET_LOCAL, oldSlot, loc);
        }
        return;
      }

      case "WithExpr": {
        const loc = locOf(expr.token);
        this.compileExpr(expr.target);
        this.chunk.emitOp(OpCode.CLONE, loc);
        for (const upd of expr.updates) {
          const uLoc = locOf(upd.name);
          this.chunk.emitOp(OpCode.DUP, uLoc);
          this.operandDepth++;
          this.compileExpr(upd.value);
          const nameIdx = this.chunk.addConstant(V.str(upd.name.lexeme));
          this.chunk.emitOpU16(OpCode.SET_PROP, nameIdx, uLoc);
          this.chunk.emitOp(OpCode.POP, uLoc);
          this.operandDepth -= 2;
        }
        return;
      }

      case "EnumInit": {
        const loc = locOf(expr.token);
        const enumName = expr.enumName.lexeme;
        const varName = expr.variant.lexeme;
        const enumIdx = this.chunk.addConstant(V.str(enumName));
        this.chunk.emitOpU16(OpCode.GET_GLOBAL, enumIdx, loc);
        this.operandDepth++;

        const provided = new Set<string>();
        for (const f of expr.fields) {
          const fLoc = locOf(f.name);
          provided.add(f.name.lexeme);
          this.chunk.emitConstant(V.str(f.name.lexeme), fLoc);
          this.operandDepth++;
          this.compileExpr(f.value);
        }

        const allFields = this.root.enumVariantFields.get(enumName)?.get(varName) ?? [];
        let totalFields = expr.fields.length;
        for (const fName of allFields) {
          if (provided.has(fName)) continue;
          this.chunk.emitConstant(V.str(fName), loc);
          this.chunk.emitOp(OpCode.NONE, loc);
          this.operandDepth += 2;
          totalFields++;
        }

        const varIdx = this.chunk.addConstant(V.str(varName));
        this.chunk.emitOpU16U8(OpCode.BUILD_ENUM, varIdx, totalFields, loc);
        return;
      }

      case "Unary": {
        const loc = locOf(expr.operator);
        const opCall = this.root.resolvedOperators?.get(expr);
        if (opCall) {
          this.emitOperatorCallee(opCall, loc);
          this.operandDepth++;
          this.compileExpr(expr.operand);
          this.chunk.emitOpU8(OpCode.CALL, 1, loc);
          return;
        }
        this.compileExpr(expr.operand);
        switch (expr.operator.type) {
          case TokenType.MINUS: this.chunk.emitOp(OpCode.NEG, loc); return;
          case TokenType.PLUS: this.chunk.emitOp(OpCode.POS, loc); return;
          case TokenType.BANG:
          case TokenType.NOT: this.chunk.emitOp(OpCode.NOT, loc); return;
          case TokenType.TILDE: this.chunk.emitOp(OpCode.BIT_NOT, loc); return;
          default:
            throw new Error(`Unhandled unary operator '${expr.operator.lexeme}'.`);
        }
      }

      case "PostfixUnary": {
        this.compileExpr(expr.operand);
        if (expr.operator.type === TokenType.BANG) {
          this.chunk.emitOp(OpCode.FACTORIAL, locOf(expr.operator));
          return;
        }
        throw new Error(`Unhandled postfix operator '${expr.operator.lexeme}'.`);
      }

      case "NullCoalesce": {
        const loc = locOf(expr.token);
        const baseDepth = this.operandDepth;
        const leftType = this.root.exprTypes?.get(expr.left);
        const rightType = this.root.exprTypes?.get(expr.right);
        const resType = this.root.exprTypes?.get(expr);
        const leftTag = numericTagFromType(leftType);
        const rightTag = numericTagFromType(rightType);
        const resTag = numericTagFromType(resType);

        this.compileExpr(expr.left);
        this.chunk.emitOp(OpCode.DUP, loc);
        this.chunk.emitOp(OpCode.NONE, loc);
        this.chunk.emitOp(OpCode.EQ, loc);
        const evalRightJump = this.chunk.emitJump(OpCode.JUMP_IF_TRUE, loc);
        if (leftTag !== undefined && resTag !== undefined && leftTag !== resTag) {
          this.chunk.emitOpU8(OpCode.CAST_NUM, resTag, loc);
        }
        const endJump = this.chunk.emitJump(OpCode.JUMP, loc);

        this.chunk.patchJump(evalRightJump);
        this.chunk.emitOp(OpCode.POP, loc);
        this.operandDepth = baseDepth;
        this.compileExpr(expr.right);
        if (
          rightType?.kind === "Optional" &&
          rightTag !== undefined &&
          resTag !== undefined &&
          rightTag !== resTag
        ) {
          this.chunk.emitOp(OpCode.DUP, loc);
          this.chunk.emitOp(OpCode.NONE, loc);
          this.chunk.emitOp(OpCode.EQ, loc);
          const skipCast = this.chunk.emitJump(OpCode.JUMP_IF_TRUE, loc);
          this.chunk.emitOpU8(OpCode.CAST_NUM, resTag, loc);
          this.chunk.patchJump(skipCast);
        }

        this.chunk.patchJump(endJump);
        return;
      }

      case "Binary": {
        const loc = locOf(expr.operator);
        const baseDepth = this.operandDepth;

        const opCall = this.root.resolvedOperators?.get(expr);
        if (opCall) {
          this.emitOperatorCallee(opCall, loc);
          this.operandDepth = baseDepth + 1;
          this.compileExpr(expr.left);
          this.compileExpr(expr.right);
          this.chunk.emitOpU8(OpCode.CALL, 2, loc);
          if (opCall.negate) this.chunk.emitOp(OpCode.NOT, loc);
          return;
        }

        if (expr.operator.type === TokenType.AMP_AMP) {
          this.compileExpr(expr.left);
          this.chunk.emitOp(OpCode.DUP, loc);
          const endJump = this.chunk.emitJump(OpCode.JUMP_IF_FALSE, loc);
          this.chunk.emitOp(OpCode.POP, loc);
          this.operandDepth = baseDepth;
          this.compileExpr(expr.right);
          this.chunk.patchJump(endJump);
          return;
        }

        if (expr.operator.type === TokenType.PIPE_PIPE) {
          this.compileExpr(expr.left);
          this.chunk.emitOp(OpCode.DUP, loc);
          const endJump = this.chunk.emitJump(OpCode.JUMP_IF_TRUE, loc);
          this.chunk.emitOp(OpCode.POP, loc);
          this.operandDepth = baseDepth;
          this.compileExpr(expr.right);
          this.chunk.patchJump(endJump);
          return;
        }

        this.compileExpr(expr.left);
        this.compileExpr(expr.right);
        this.emitBinaryOp(expr.operator);
        return;
      }

      case "ApproxEqual": {
        const loc = locOf(expr.operator);
        const opCall = this.root.resolvedOperators?.get(expr);
        if (opCall) {
          this.emitOperatorCallee(opCall, loc);
          this.operandDepth++;
          this.compileExpr(expr.left);
          this.compileExpr(expr.right);
          this.compileExpr(expr.tolerance);
          this.chunk.emitOpU8(OpCode.CALL, 3, loc);
          return;
        }
        this.compileExpr(expr.left);
        this.compileExpr(expr.right);
        this.compileExpr(expr.tolerance);
        this.chunk.emitOp(OpCode.APPROX_EQ_TOL, locOf(expr.operator));
        return;
      }

      case "Block": {
        const loc = locOf(expr.token);
        if (expr.statements.length === 0 && !expr.returnExpr) {
          const resolved = this.root.exprTypes?.get(expr);
          if (resolved?.kind === "Map") {
            this.chunk.emitOpU16(OpCode.BUILD_MAP, 0, loc);
            return;
          }
          if (resolved?.kind === "Set") {
            this.chunk.emitOpU16(OpCode.BUILD_SET, 0, loc);
            return;
          }
        }
        this.beginScope();
        try {
          const hoisted = new Map<
            Extract<Stmt, { kind: "FuncDecl" }>,
            { slot: number; constIdx: number }
          >();

          for (const stmt of expr.statements) {
            if (stmt.kind === "FuncDecl") {
              const fnLoc = locOf(stmt.identifier);
              const fnKey = this.root.resolvedNames?.get(stmt) ?? stmt.identifier.lexeme;
              const slot = this.declareLocal(fnKey);
              const constIdx = this.chunk.addConstant(V.void);
              this.chunk.emitOpU16(OpCode.CLOSURE, constIdx, fnLoc);
              this.chunk.emitOpU16(OpCode.SET_LOCAL, slot, fnLoc);
              this.chunk.emitOp(OpCode.POP, fnLoc);
              hoisted.set(stmt, { slot, constIdx });
            }
          }

          for (const stmt of expr.statements) {
            if (stmt.kind === "FuncDecl") {
              const info = hoisted.get(stmt)!;
              const proto = this.compileFunctionProto(stmt);
              this.chunk.constants[info.constIdx] = { kind: "Function", proto, upvalues: [] };
            } else {
              this.compileStmt(stmt);
            }
          }

          if (expr.returnExpr) {
            this.compileExpr(expr.returnExpr);
          } else {
            this.chunk.emitOp(OpCode.VOID, loc);
          }
        } finally {
          this.endScope();
        }
        return;
      }

      case "If": {
        const loc = locOf(expr.token);
        const baseDepth = this.operandDepth;

        this.compileExpr(expr.condition);
        const elseJump = this.chunk.emitJump(OpCode.JUMP_IF_FALSE, loc);
        this.operandDepth = baseDepth;

        if (expr.fail) {
          this.compileExpr(expr.success);
          const endJump = this.chunk.emitJump(OpCode.JUMP, loc);

          this.chunk.patchJump(elseJump);
          this.operandDepth = baseDepth;
          this.compileExpr(expr.fail);
          this.chunk.patchJump(endJump);
        } else {
          this.compileExpr(expr.success);
          this.chunk.emitOp(OpCode.POP, loc);
          this.chunk.patchJump(elseJump);
          this.chunk.emitOp(OpCode.VOID, loc);
        }
        return;
      }

      case "While": {
        const loc = locOf(expr.token);
        const baseDepth = this.operandDepth;
        const firstSlot = this.nextLocalSlot;
        const loopStart = this.chunk.code.length;
        this.chunk.emitOpU16(OpCode.CLOSE_UPVALUE, firstSlot, loc);

        const loopCtx: LoopCompileCtx = {
          startOffset: loopStart,
          operandDepth: baseDepth,
          bareBreakJumps: [],
          valueBreakJumps: [],
          handlerDepth: this.handlerDepth,
        };

        this.compileExpr(expr.condition);
        const exitJump = this.chunk.emitJump(OpCode.JUMP_IF_FALSE, loc);
        this.operandDepth = baseDepth;

        this.loopStack.push(loopCtx);
        try {
          this.compileExpr(expr.block);
          this.chunk.emitOp(OpCode.POP, loc);
          this.operandDepth = baseDepth;
          this.chunk.emitLoop(loopStart, loc);
        } finally {
          this.loopStack.pop();
        }

        if (loopCtx.resultSlot !== undefined) {
          this.chunk.patchJump(exitJump);
          this.chunk.emitOp(OpCode.NONE, loc);
          const afterLoop = this.chunk.emitJump(OpCode.JUMP, loc);

          for (const j of loopCtx.valueBreakJumps) {
            this.chunk.patchJump(j);
          }
          this.chunk.emitOpU16(OpCode.GET_LOCAL, loopCtx.resultSlot, loc);
          this.chunk.patchJump(afterLoop);
        } else {
          this.chunk.patchJump(exitJump);
          for (const j of loopCtx.bareBreakJumps) {
            this.chunk.patchJump(j);
          }
          this.chunk.emitOp(OpCode.VOID, loc);
        }
        return;
      }

      case "Match": {
        const loc = locOf(expr.token);
        const baseDepth = this.operandDepth;
        const subjectSlot = this.allocTempSlot();

        this.compileExpr(expr.expr);
        this.chunk.emitOpU16(OpCode.SET_LOCAL, subjectSlot, loc);
        this.chunk.emitOp(OpCode.POP, loc);
        this.operandDepth = baseDepth;

        if (expr.arms.length === 0) {
          this.chunk.emitOp(OpCode.VOID, loc);
          return;
        }

        const endJumps: number[] = [];

        for (const arm of expr.arms) {
          this.beginScope();
          const failJumps: number[] = [];
          try {
            this.operandDepth = baseDepth;
            this.compilePattern(arm.pattern, subjectSlot, failJumps, baseDepth);

            if (arm.guard) {
              this.operandDepth = baseDepth;
              this.compileExpr(arm.guard);
              failJumps.push(this.chunk.emitJump(OpCode.JUMP_IF_FALSE, locOf(arm.pattern.token)));
              this.operandDepth = baseDepth;
            }

            this.operandDepth = baseDepth;
            this.compileExpr(arm.success);
            endJumps.push(this.chunk.emitJump(OpCode.JUMP, loc));
          } finally {
            this.endScope();
          }

          for (const fj of failJumps) {
            this.chunk.patchJump(fj);
          }
        }

        this.chunk.emitOp(OpCode.VOID, loc);

        for (const ej of endJumps) {
          this.chunk.patchJump(ej);
        }
        this.operandDepth = baseDepth + 1;
        return;
      }

      case "For": {
        const loc = locOf(expr.token);
        const baseDepth = this.operandDepth;

        this.beginScope();
        try {
          const iterSlot = this.allocTempSlot();
          const firstSlot = this.nextLocalSlot;
          let iterTarget = expr.expr;
          while (iterTarget.kind === "Grouping") iterTarget = iterTarget.expr;
          if (iterTarget.kind === "ListDynamicLit") {
            this.compileExpr(iterTarget.start);
            this.compileExpr(iterTarget.end);
            if (iterTarget.step) this.compileExpr(iterTarget.step);
            const flags = (iterTarget.inclusive ? 1 : 0) | (iterTarget.step ? 2 : 0);
            this.chunk.emitOpU8(OpCode.ITER_RANGE, flags, locOf(iterTarget.token));
          } else {
            this.compileExpr(expr.expr);
            this.chunk.emitOp(OpCode.ITER_INIT, loc);
          }
          this.chunk.emitOpU16(OpCode.SET_LOCAL, iterSlot, loc);
          this.chunk.emitOp(OpCode.POP, loc);
          this.operandDepth = baseDepth;

          const destructSlot = expr.destruct ? this.allocTempSlot() : undefined;
          const varSlot =
            !expr.destruct && expr.identifier.type !== TokenType.UNDERLINE
              ? this.declareLocal(expr.identifier.lexeme)
              : undefined;

          const loopStart = this.chunk.code.length;
          this.chunk.emitOpU16(OpCode.CLOSE_UPVALUE, firstSlot, loc);
          const loopCtx: LoopCompileCtx = {
            startOffset: loopStart,
            operandDepth: baseDepth,
            bareBreakJumps: [],
            valueBreakJumps: [],
            handlerDepth: this.handlerDepth,
          };

          this.chunk.emitOpU16(OpCode.GET_LOCAL, iterSlot, loc);
          const exitJump = this.chunk.emitJump(OpCode.ITER_NEXT, loc);
          if (destructSlot !== undefined) {
            this.chunk.emitOpU16(OpCode.SET_LOCAL, destructSlot, loc);
            this.chunk.emitOp(OpCode.POP, loc);
            this.operandDepth = baseDepth;
            this.compileDestructBind(expr.destruct!, destructSlot, false, baseDepth);
          } else {
            if (varSlot !== undefined) {
              this.chunk.emitOpU16(OpCode.SET_LOCAL, varSlot, loc);
            }
            this.chunk.emitOp(OpCode.POP, loc);
            this.operandDepth = baseDepth;
          }

          this.loopStack.push(loopCtx);
          try {
            this.compileExpr(expr.block);
            this.chunk.emitOp(OpCode.POP, loc);
            this.operandDepth = baseDepth;
            this.chunk.emitLoop(loopStart, loc);
          } finally {
            this.loopStack.pop();
          }

          if (loopCtx.resultSlot !== undefined) {
            this.chunk.patchJump(exitJump);
            this.chunk.emitOp(OpCode.NONE, loc);
            const afterLoop = this.chunk.emitJump(OpCode.JUMP, loc);

            for (const j of loopCtx.valueBreakJumps) {
              this.chunk.patchJump(j);
            }
            this.chunk.emitOpU16(OpCode.GET_LOCAL, loopCtx.resultSlot, loc);
            this.chunk.patchJump(afterLoop);
          } else {
            this.chunk.patchJump(exitJump);
            for (const j of loopCtx.bareBreakJumps) {
              this.chunk.patchJump(j);
            }
            this.chunk.emitOp(OpCode.VOID, loc);
          }
        } finally {
          this.endScope();
        }
        return;
      }

      case "Try": {
        const loc = locOf(expr.token);
        const baseDepth = this.operandDepth;
        const hasFinally = Boolean(expr.finallyBlock);
        const handlerDepthBefore = this.handlerDepth;

        let finallyOnThrowJump: number | undefined;
        if (hasFinally) {
          finallyOnThrowJump = this.chunk.emitJump(OpCode.PUSH_HANDLER, loc);
          this.handlerDepth++;
          this.finallyStack.push({
            finallyBlock: expr.finallyBlock!,
            loopDepth: this.loopStack.length,
            handlerDepthBefore,
          });
        }

        if (expr.catches.length > 0) {
          const catchJump = this.chunk.emitJump(OpCode.PUSH_HANDLER, loc);
          this.handlerDepth++;

          this.operandDepth = baseDepth;
          this.compileExpr(expr.body);

          this.chunk.emitOp(OpCode.POP_HANDLER, loc);
          this.handlerDepth--;

          const afterCatchJump = this.chunk.emitJump(OpCode.JUMP, loc);

          this.chunk.patchJump(catchJump);
          const errSlot = this.allocTempSlot();
          this.chunk.emitOpU16(OpCode.SET_LOCAL, errSlot, loc);
          this.chunk.emitOp(OpCode.POP, loc);
          this.operandDepth = baseDepth;

          const endCatchJumps: number[] = [];
          let hasCatchAll = false;

          for (const arm of expr.catches) {
            const armLoc = locOf(arm.token);
            const errClassName =
              arm.errorType?.kind === "NamedType" ? arm.errorType.name.lexeme : "Error";
            let nextArmJump: number | undefined;

            if (errClassName === "Error") {
              hasCatchAll = true;
            } else {
              this.chunk.emitOpU16(OpCode.GET_LOCAL, errSlot, armLoc);
              const clsIdx = this.chunk.addConstant(V.str(errClassName));
              this.chunk.emitOpU16(OpCode.GET_GLOBAL, clsIdx, armLoc);
              this.chunk.emitOp(OpCode.IS_INSTANCE, armLoc);
              nextArmJump = this.chunk.emitJump(OpCode.JUMP_IF_FALSE, armLoc);
            }

            this.beginScope();
            try {
              if (arm.binding) {
                const bindSlot = this.declareLocal(arm.binding.lexeme);
                this.chunk.emitOpU16(OpCode.GET_LOCAL, errSlot, armLoc);
                this.chunk.emitOpU16(OpCode.SET_LOCAL, bindSlot, armLoc);
                this.chunk.emitOp(OpCode.POP, armLoc);
              }
              this.operandDepth = baseDepth;
              this.compileExpr(arm.body);
            } finally {
              this.endScope();
            }

            endCatchJumps.push(this.chunk.emitJump(OpCode.JUMP, armLoc));
            if (nextArmJump !== undefined) {
              this.chunk.patchJump(nextArmJump);
            }
          }

          if (!hasCatchAll) {
            this.chunk.emitOpU16(OpCode.GET_LOCAL, errSlot, loc);
            this.chunk.emitOp(OpCode.THROW, loc);
          }

          this.chunk.patchJump(afterCatchJump);
          for (const j of endCatchJumps) this.chunk.patchJump(j);
        } else {
          this.operandDepth = baseDepth;
          this.compileExpr(expr.body);
        }

        if (hasFinally) {
          this.finallyStack.pop();
          this.chunk.emitOp(OpCode.POP_HANDLER, loc);
          this.handlerDepth--;

          this.operandDepth = baseDepth + 1;
          this.compileExpr(expr.finallyBlock!);
          this.chunk.emitOp(OpCode.POP, loc);
          const afterFinallyJump = this.chunk.emitJump(OpCode.JUMP, loc);

          this.chunk.patchJump(finallyOnThrowJump!);
          const rethrowSlot = this.allocTempSlot();
          this.chunk.emitOpU16(OpCode.SET_LOCAL, rethrowSlot, loc);
          this.chunk.emitOp(OpCode.POP, loc);
          this.operandDepth = baseDepth;
          this.compileExpr(expr.finallyBlock!);
          this.chunk.emitOp(OpCode.POP, loc);
          this.chunk.emitOpU16(OpCode.GET_LOCAL, rethrowSlot, loc);
          this.chunk.emitOp(OpCode.THROW, loc);

          this.chunk.patchJump(afterFinallyJump);
        }

        this.operandDepth = baseDepth + 1;
        return;
      }

      case "MemberAccess": {
        const loc = locOf(expr.name);
        if (expr.optional) {
          this.compileExpr(expr.object);
          this.chunk.emitOp(OpCode.DUP, loc);
          this.chunk.emitOp(OpCode.NONE, loc);
          this.chunk.emitOp(OpCode.EQ, loc);
          const noneJump = this.chunk.emitJump(OpCode.JUMP_IF_TRUE, loc);
          const propKey = this.root.resolvedNames?.get(expr) ?? expr.name.lexeme;
          const nameIdx = this.chunk.addConstant(V.str(propKey));
          this.chunk.emitOpU16(OpCode.GET_PROP, nameIdx, loc);
          if (expr.name.lexeme === "keys" || expr.name.lexeme === "values") {
            const listTag = listElemNumericTag(this.root.exprTypes?.get(expr));
            if (listTag !== undefined) this.chunk.emitOpU8(OpCode.CAST_NUM, listTag, loc);
          }
          const endJump = this.chunk.emitJump(OpCode.JUMP, loc);
          this.chunk.patchJump(noneJump);
          const resType = this.root.exprTypes?.get(expr);
          if (resType?.kind === "Primitive" && resType.name === "Void") {
            this.chunk.emitOp(OpCode.POP, loc);
            this.chunk.emitOp(OpCode.VOID, loc);
          }
          this.chunk.patchJump(endJump);
          return;
        }
        this.compileExpr(expr.object);
        const propKey = this.root.resolvedNames?.get(expr) ?? expr.name.lexeme;
        const nameIdx = this.chunk.addConstant(V.str(propKey));
        this.chunk.emitOpU16(OpCode.GET_PROP, nameIdx, loc);
        if (expr.name.lexeme === "keys" || expr.name.lexeme === "values") {
          const listTag = listElemNumericTag(this.root.exprTypes?.get(expr));
          if (listTag !== undefined) this.chunk.emitOpU8(OpCode.CAST_NUM, listTag, loc);
        }
        return;
      }

      case "ThisExpr": {
        const loc = locOf(expr.token);
        const local = this.resolveLocal("this");
        if (local) {
          this.chunk.emitOpU16(OpCode.GET_LOCAL, local.slot, loc);
          return;
        }
        const upvalue = this.resolveUpvalue("this");
        if (upvalue) {
          this.chunk.emitOpU16(OpCode.GET_UPVALUE, upvalue.index, loc);
          return;
        }
        throw new Error("Compiler error: 'this' used outside a struct method.");
      }

      case "FunctionCall": {
        const loc = locOf(expr.token);
        const isOptCall = expr.object.kind === "MemberAccess" && Boolean(expr.object.optional);
        const baseDepth = this.operandDepth;
        let noneJump: number | undefined;

        if (isOptCall) {
          const member = expr.object as Extract<Expr, { kind: "MemberAccess" }>;
          this.compileExpr(member.object);
          this.chunk.emitOp(OpCode.DUP, loc);
          this.chunk.emitOp(OpCode.NONE, loc);
          this.chunk.emitOp(OpCode.EQ, loc);
          noneJump = this.chunk.emitJump(OpCode.JUMP_IF_TRUE, loc);
          const propKey = this.root.resolvedNames?.get(member) ?? member.name.lexeme;
          const nameIdx = this.chunk.addConstant(V.str(propKey));
          this.chunk.emitOpU16(OpCode.GET_PROP, nameIdx, locOf(member.name));
          this.operandDepth = baseDepth + 1;
        }

        const hasInout = expr.args.some((a) => a.kind === "InoutArg");
        if (!hasInout) {
          if (!isOptCall) this.compileExpr(expr.object);
          for (const arg of expr.args) {
            this.compileExpr(arg);
          }
          const resolvedInit = this.root.resolvedNames?.get(expr);
          if (resolvedInit !== undefined) {
            const initIdx = this.chunk.addConstant(V.str(resolvedInit));
            this.chunk.emitOpU16U8(OpCode.CONSTRUCT, initIdx, expr.args.length, loc);
          } else {
            this.chunk.emitOpU8(OpCode.CALL, expr.args.length, loc);
          }
        } else {
          const writebacks: Array<{
            readonly target: AssignTarget;
            readonly boxSlot: number;
            readonly indexSlots: Map<Expr, number>;
            readonly loc: SourceLoc;
          }> = [];

          if (!isOptCall) this.compileExpr(expr.object);

          for (const arg of expr.args) {
            if (arg.kind !== "InoutArg") {
              this.compileExpr(arg);
              continue;
            }
            const aLoc = locOf(arg.token);
            const indexSlots = new Map<Expr, number>();
            this.preEvalTargetIndexes(arg.target, indexSlots, aLoc);

            const depthBeforeRead = this.operandDepth;
            this.emitTargetRead(arg.target, indexSlots);
            this.chunk.emitOp(OpCode.MAKE_INOUT, aLoc);
            const boxSlot = this.allocTempSlot();
            this.chunk.emitOpU16(OpCode.SET_LOCAL, boxSlot, aLoc);
            this.operandDepth = depthBeforeRead + 1;

            writebacks.push({ target: arg.target, boxSlot, indexSlots, loc: aLoc });
          }

          const resolvedInit = this.root.resolvedNames?.get(expr);
          if (resolvedInit !== undefined) {
            const initIdx = this.chunk.addConstant(V.str(resolvedInit));
            this.chunk.emitOpU16U8(OpCode.CONSTRUCT, initIdx, expr.args.length, loc);
          } else {
            this.chunk.emitOpU8(OpCode.CALL, expr.args.length, loc);
          }

          const retSlot = this.allocTempSlot();
          this.chunk.emitOpU16(OpCode.SET_LOCAL, retSlot, loc);
          this.chunk.emitOp(OpCode.POP, loc);
          this.operandDepth = baseDepth;

          for (const wb of writebacks) {
            this.emitTargetWriteBack(wb.target, wb.boxSlot, wb.indexSlots, wb.loc);
            this.operandDepth = baseDepth;
          }

          this.chunk.emitOpU16(OpCode.GET_LOCAL, retSlot, loc);
        }

        if (noneJump !== undefined) {
          const endJump = this.chunk.emitJump(OpCode.JUMP, loc);
          this.chunk.patchJump(noneJump);
          const resType = this.root.exprTypes?.get(expr);
          if (resType?.kind === "Primitive" && resType.name === "Void") {
            this.chunk.emitOp(OpCode.POP, loc);
            this.chunk.emitOp(OpCode.VOID, loc);
          }
          this.chunk.patchJump(endJump);
        }

        const listTag = listElemNumericTag(this.root.exprTypes?.get(expr));
        if (listTag !== undefined) {
          this.chunk.emitOpU8(OpCode.CAST_NUM, listTag, loc);
        }
        this.operandDepth = baseDepth + 1;
        return;
      }

      case "Lambda": {
        const proto = this.compileLambdaProto(expr);
        const idx = this.chunk.addConstant({ kind: "Function", proto, upvalues: [] });
        this.chunk.emitOpU16(OpCode.CLOSURE, idx, locOf(expr.token));
        return;
      }

      default:
        throw new Error(`Expression '${expr.kind}' is not implemented yet.`);
    }
  }

  private emitBinaryOp(op: Token): void {
    const loc = locOf(op);
    switch (op.type) {
      case TokenType.PLUS: this.chunk.emitOp(OpCode.ADD, loc); return;
      case TokenType.MINUS: this.chunk.emitOp(OpCode.SUB, loc); return;
      case TokenType.STAR: this.chunk.emitOp(OpCode.MUL, loc); return;
      case TokenType.SLASH: this.chunk.emitOp(OpCode.DIV, loc); return;
      case TokenType.DIV: this.chunk.emitOp(OpCode.INT_DIV, loc); return;
      case TokenType.PERCENT: this.chunk.emitOp(OpCode.MOD, loc); return;
      case TokenType.STAR_STAR: this.chunk.emitOp(OpCode.POW, loc); return;
      case TokenType.AMP: this.chunk.emitOp(OpCode.BIT_AND, loc); return;
      case TokenType.PIPE: this.chunk.emitOp(OpCode.BIT_OR, loc); return;
      case TokenType.CARET: this.chunk.emitOp(OpCode.BIT_XOR, loc); return;
      case TokenType.LESS_LESS: this.chunk.emitOp(OpCode.SHL, loc); return;
      case TokenType.GREATER_GREATER: this.chunk.emitOp(OpCode.SHR, loc); return;
      case TokenType.EQUAL_EQUAL: this.chunk.emitOp(OpCode.EQ, loc); return;
      case TokenType.BANG_EQUAL: this.chunk.emitOp(OpCode.NEQ, loc); return;
      case TokenType.TILDE_EQUAL: this.chunk.emitOp(OpCode.APPROX_EQ, loc); return;
      case TokenType.LESS: this.chunk.emitOp(OpCode.LT, loc); return;
      case TokenType.LESS_EQUAL: this.chunk.emitOp(OpCode.LE, loc); return;
      case TokenType.GREATER: this.chunk.emitOp(OpCode.GT, loc); return;
      case TokenType.GREATER_EQUAL: this.chunk.emitOp(OpCode.GE, loc); return;
      case TokenType.CROSS: this.chunk.emitOp(OpCode.CROSS, loc); return;
      case TokenType.IN: this.chunk.emitOp(OpCode.IN, loc); return;
      case TokenType.UNION: this.chunk.emitOp(OpCode.UNION, loc); return;
      case TokenType.INTER: this.chunk.emitOp(OpCode.INTER, loc); return;
      case TokenType.BACKSLASH: this.chunk.emitOp(OpCode.SET_DIFF, loc); return;
      default:
        throw new Error(`Operator '${op.lexeme}' is not implemented yet.`);
    }
  }
}
