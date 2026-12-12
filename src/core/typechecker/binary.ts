import { TypeCheckError } from "../diagnostics.js";
import { Token, TokenType } from "../token.js";
import { Type, typeToString, promoteNumeric, Types, isNumeric, isInteger, promoteInteger, typeEquals, isOrderedNumeric, isOrdered, isAssignable, ConformationChecker } from "../types.js";

export function canonicalOperatorName(token: Token): string {
  switch (token.type) {
    case TokenType.BANG_EQUAL: return "!=";
    case TokenType.TILDE_EQUAL: return "~=";
    case TokenType.LESS_EQUAL: return "<=";
    case TokenType.GREATER_EQUAL: return ">=";
    case TokenType.CROSS: return "cross";
    case TokenType.UNION: return "union";
    case TokenType.INTER: return "inter";
    case TokenType.BACKSLASH: return "\\";
    case TokenType.STAR: return "*";
    case TokenType.NOT: return "!";
    default: return token.lexeme;
  }
}

export function checkBinary(op: Token, left: Type, right: Type, conformsTo: ConformationChecker): Type {
  const fail = (): never => {
    throw new TypeCheckError(
      `Operator '${op.lexeme}' cannot be applied to '${typeToString(left)}' and '${typeToString(right)}'.`,
      op
    );
  };

  switch (op.type) {
    // Additive: numbers, vectors, matrices, string concat
    case TokenType.PLUS:
    case TokenType.MINUS: {
      const num = promoteNumeric(left, right);
      if (num) return num;

      if (left.kind === "Vector" && right.kind === "Vector") {
        return { kind: "Vector", element: promoteNumeric(left.element, right.element)! };
      }
      if (left.kind === "Matrix" && right.kind === "Matrix") {
        return { kind: "Matrix", element: promoteNumeric(left.element, right.element)! };
      }

      const isStr = (t: Type) => t.kind === "Primitive" && t.name === "String";
      const isVoidLike = (t: Type) =>
        t.kind === "Primitive" && (t.name === "Void" || t.name === "Never");

      if (
        op.type === TokenType.PLUS &&
        ((isStr(left) && !isVoidLike(right)) || (isStr(right) && !isVoidLike(left)))
      ) {
        return Types.String;
      }

      return fail();
    }

    // Multiplicative: numbers, scalar*vec/mat, mat*vec, mat*mat, dot product
    case TokenType.STAR: {
      const num = promoteNumeric(left, right);
      if (num) return num;

      if (isNumeric(left) && right.kind === "Vector") {
        return { kind: "Vector", element: promoteNumeric(left, right.element)! };
      }
      if (left.kind === "Vector" && isNumeric(right)) {
        return { kind: "Vector", element: promoteNumeric(left.element, right)! };
      }
      if (isNumeric(left) && right.kind === "Matrix") {
        return { kind: "Matrix", element: promoteNumeric(left, right.element)! };
      }
      if (left.kind === "Matrix" && isNumeric(right)) {
        return { kind: "Matrix", element: promoteNumeric(left.element, right)! };
      }
      if (left.kind === "Matrix" && right.kind === "Vector") {
        return { kind: "Vector", element: promoteNumeric(left.element, right.element)! };
      }
      if (left.kind === "Vector" && right.kind === "Matrix") {
        return { kind: "Vector", element: promoteNumeric(left.element, right.element)! };
      }
      if (left.kind === "Matrix" && right.kind === "Matrix") {
        return { kind: "Matrix", element: promoteNumeric(left.element, right.element)! };
      }
      if (left.kind === "Vector" && right.kind === "Vector") {
        return promoteNumeric(left.element, right.element)!;
      }
      return fail();
    }

    // True division
    case TokenType.SLASH: {
      const num = promoteNumeric(left, right);
      if (num) return isInteger(num) ? Types.Double : num;

      if (left.kind === "Vector" && isNumeric(right)) {
        const elem = promoteNumeric(left.element, right)!;
        return { kind: "Vector", element: isInteger(elem) ? Types.Double : elem };
      }
      if (left.kind === "Matrix" && isNumeric(right)) {
        const elem = promoteNumeric(left.element, right)!;
        return { kind: "Matrix", element: isInteger(elem) ? Types.Double : elem };
      }
      return fail();
    }

    // Power: numbers and Matrix ** Int
    case TokenType.STAR_STAR: {
      const num = promoteNumeric(left, right);
      if (num) return num;
      if (left.kind === "Matrix" && isInteger(right)) {
        const isComplex =
          left.element.kind === "Primitive" && left.element.name === "Complex";
        return { kind: "Matrix", element: isComplex ? Types.Complex : Types.Double };
      }
      return fail();
    }

    // Integer-only arithmetic & bitwise
    case TokenType.DIV:
    case TokenType.PERCENT:
    case TokenType.AMP:
    case TokenType.PIPE:
    case TokenType.CARET:
    case TokenType.LESS_LESS:
    case TokenType.GREATER_GREATER:
      return promoteInteger(left, right) ?? fail();

    // Vector cross product
    case TokenType.CROSS: {
      if (left.kind === "Vector" && right.kind === "Vector") {
        return { kind: "Vector", element: promoteNumeric(left.element, right.element)! };
      }
      return fail();
    }

    // Set algebra
    case TokenType.UNION:
    case TokenType.INTER:
    case TokenType.BACKSLASH:
      if (left.kind === "Set" && right.kind === "Set" && typeEquals(left.element, right.element)) {
        return left;
      }
      return fail();

    // Ordering
    case TokenType.LESS:
    case TokenType.LESS_EQUAL:
    case TokenType.GREATER:
    case TokenType.GREATER_EQUAL:
      if (isOrderedNumeric(left) && isOrderedNumeric(right)) return Types.Boolean;
      if (
        left.kind === "Primitive" && left.name === "String" &&
        right.kind === "Primitive" && right.name === "String"
      ) {
        return Types.Boolean;
      }
      if (
        left.kind === "Tuple" &&
        right.kind === "Tuple" &&
        typeEquals(left, right) &&
        isOrdered(left)
      ) {
        return Types.Boolean;
      }
      return fail();

    // Approximate equality (~=)
    case TokenType.TILDE_EQUAL:
      if (
        (isNumeric(left) && isNumeric(right)) ||
        (left.kind === "Vector" && right.kind === "Vector") ||
        (left.kind === "Matrix" && right.kind === "Matrix")
      ) {
        return Types.Boolean;
      }
      return fail();

    // Exact equality
    case TokenType.EQUAL_EQUAL:
    case TokenType.BANG_EQUAL:
      if (
        promoteNumeric(left, right) ||
        (left.kind === "Vector" && right.kind === "Vector") ||
        (left.kind === "Matrix" && right.kind === "Matrix") ||
        isAssignable(left, right, conformsTo) ||
        isAssignable(right, left, conformsTo)
      ) {
        return Types.Boolean;
      }
      return fail();

    // Logical
    case TokenType.AMP_AMP:
    case TokenType.PIPE_PIPE:
      if (isAssignable(left, Types.Boolean, conformsTo) && isAssignable(right, Types.Boolean, conformsTo)) {
        return Types.Boolean;
      }
      return fail();

    // Membership
    case TokenType.IN:
      if ((right.kind === "List" || right.kind === "Set" || right.kind === "Deque" || right.kind === "Heap")
        && isAssignable(left, right.element, conformsTo)) {
        return Types.Boolean;
      }
      if (right.kind === "Map" && isAssignable(left, right.key, conformsTo)) return Types.Boolean;
      if (
        left.kind === "Primitive" && left.name === "String" &&
        right.kind === "Primitive" && right.name === "String"
      ) {
        return Types.Boolean;
      }
      return fail();

    default:
      return fail();
  }
}

export function validateOperatorDecl(
  ownerName: string,
  opToken: Token,
  params: readonly Type[],
  inoutParams: readonly boolean[] | undefined
): void {
  const op = canonicalOperatorName(opToken);
  if (inoutParams?.some(Boolean)) {
    throw new TypeCheckError(`Operator '${op}' cannot have 'inout' parameters.`, opToken);
  }
  const validArity =
    op === "+" || op === "-"
      ? params.length === 1 || params.length === 2
      : op === "!" || op === "~"
        ? params.length === 1
        : op === "~="
          ? params.length === 2 || params.length === 3
          : params.length === 2;
  if (!validArity) {
    throw new TypeCheckError(
      `Operator '${op}' cannot be declared with ${params.length} parameter(s).`,
      opToken
    );
  }
  const involvesOwner = params.some(
    (p) => (p.kind === "Struct" || p.kind === "Enum") && p.name === ownerName
  );
  if (!involvesOwner) {
    throw new TypeCheckError(
      `Operator '${op}' on '${ownerName}' must have at least one parameter of type '${ownerName}'.`,
      opToken
    );
  }
}
