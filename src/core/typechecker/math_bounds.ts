import { Expr } from "../ast.js";
import { TokenType } from "../token.js";
import { Type, isOrderedNumeric } from "../types.js";

function unwrapGrouping(expr: Expr): Expr {
  let cur = expr;
  while (cur.kind === "Grouping") cur = cur.expr;
  return cur;
}

function isRealExpr(expr: Expr, exprTypes: ReadonlyMap<Expr, Type>): boolean {
  const t = exprTypes.get(expr);
  return t !== undefined && isOrderedNumeric(t);
}

/**
 * Soundly proves that a real numeric expression evaluates to a value >= 0
 */
export function isGuaranteedNonNegative(
  raw: Expr,
  exprTypes: ReadonlyMap<Expr, Type>
): boolean {
  const expr = unwrapGrouping(raw);
  if (isGuaranteedPositive(expr, exprTypes)) return true;

  switch (expr.kind) {
    case "IntLit":
      return expr.value >= 0n;
    case "FloatLit":
      return expr.value >= 0;

    case "Unary":
      return expr.operator.type === TokenType.PLUS && isGuaranteedNonNegative(expr.operand, exprTypes);

    case "Binary": {
      if (!isRealExpr(expr, exprTypes)) return false;
      switch (expr.operator.type) {
        case TokenType.PLUS:
        case TokenType.STAR:
        case TokenType.SLASH:
          return (
            isGuaranteedNonNegative(expr.left, exprTypes) &&
            isGuaranteedNonNegative(expr.right, exprTypes)
          );
        case TokenType.STAR_STAR: {
          if (isGuaranteedNonNegative(expr.left, exprTypes)) return true;
          const exp = unwrapGrouping(expr.right);
          return (
            isRealExpr(expr.left, exprTypes) &&
            exp.kind === "IntLit" &&
            exp.value > 0n &&
            exp.value % 2n === 0n
          );
        }
        default:
          return false;
      }
    }

    case "MemberAccess": {
      const prop = expr.name.lexeme;
      return (
        prop === "abs" ||
        prop === "norm" ||
        prop === "sqrt" ||
        prop === "length" ||
        prop === "rows" ||
        prop === "cols"
      );
    }

    case "FunctionCall": {
      if (expr.object.kind !== "Identifier") return false;
      const fn = expr.object.name;
      if (
        fn === "hypot" ||
        fn === "gcd" ||
        fn === "lcm" ||
        fn === "comb" ||
        fn === "perm" ||
        fn === "rank" ||
        fn === "variance" ||
        fn === "sampleVariance" ||
        fn === "stddev" ||
        fn === "rand"
      ) {
        return true;
      }
      if (fn === "max" && expr.args.length === 2) {
        return (
          isGuaranteedNonNegative(expr.args[0], exprTypes) ||
          isGuaranteedNonNegative(expr.args[1], exprTypes)
        );
      }
      if (fn === "min" && expr.args.length === 2) {
        return (
          isGuaranteedNonNegative(expr.args[0], exprTypes) &&
          isGuaranteedNonNegative(expr.args[1], exprTypes)
        );
      }
      if (fn === "clamp" && expr.args.length === 3) {
        return isGuaranteedNonNegative(expr.args[1], exprTypes);
      }
      return false;
    }

    case "If":
      return (
        expr.fail !== undefined &&
        isGuaranteedNonNegative(expr.success, exprTypes) &&
        isGuaranteedNonNegative(expr.fail, exprTypes)
      );

    case "Block":
      return expr.returnExpr !== undefined && isGuaranteedNonNegative(expr.returnExpr, exprTypes);

    default:
      return false;
  }
}

/**
 * Soundly proves that a real numeric expression evaluates to a value > 0.
 */
export function isGuaranteedPositive(
  raw: Expr,
  exprTypes: ReadonlyMap<Expr, Type>
): boolean {
  const expr = unwrapGrouping(raw);
  switch (expr.kind) {
    case "IntLit":
      return expr.value > 0n;
    case "FloatLit":
      return expr.value > 0;
    case "Unary":
      return expr.operator.type === TokenType.PLUS && isGuaranteedPositive(expr.operand, exprTypes);
    case "Binary": {
      if (!isRealExpr(expr, exprTypes)) return false;
      if (expr.operator.type === TokenType.PLUS) {
        return (
          (isGuaranteedPositive(expr.left, exprTypes) && isGuaranteedNonNegative(expr.right, exprTypes)) ||
          (isGuaranteedNonNegative(expr.left, exprTypes) && isGuaranteedPositive(expr.right, exprTypes))
        );
      }
      if (expr.operator.type === TokenType.STAR || expr.operator.type === TokenType.SLASH) {
        return isGuaranteedPositive(expr.left, exprTypes) && isGuaranteedPositive(expr.right, exprTypes);
      }
      if (expr.operator.type === TokenType.STAR_STAR) {
        return isGuaranteedPositive(expr.left, exprTypes);
      }
      return false;
    }
    case "FunctionCall":
      return (
        expr.object.kind === "Identifier" &&
        (expr.object.name === "exp" || expr.object.name === "cosh")
      );
    default:
      return false;
  }
}

export function isProvablySafeBuiltinMember(
  objExpr: Expr,
  objType: Type,
  prop: string,
  exprTypes: ReadonlyMap<Expr, Type>
): boolean {
  const inner = unwrapGrouping(objExpr);
  if (prop === "sqrt" && isOrderedNumeric(objType)) {
    return isGuaranteedNonNegative(inner, exprTypes);
  }
  if ((prop === "det" || prop === "trace") && inner.kind === "MatrixLit") {
    return inner.nbRows === inner.nbCols;
  }
  if ((prop === "mean" || prop === "min" || prop === "max") && inner.kind === "VectorLit") {
    return inner.elements.length > 0;
  }
  return false;
}

export function isProvablySafeBuiltinCall(
  name: string,
  args: readonly Expr[],
  exprTypes: ReadonlyMap<Expr, Type>
): boolean {
  switch (name) {
    case "identity":
      return args.length === 1 && isGuaranteedPositive(args[0], exprTypes);
    case "zeros":
    case "ones":
      return (
        args.length === 2 &&
        isGuaranteedPositive(args[0], exprTypes) &&
        isGuaranteedPositive(args[1], exprTypes)
      );
    case "zeroVec":
    case "randVec":
      return args.length === 1 && isGuaranteedNonNegative(args[0], exprTypes);
    case "linspace":
      return args.length === 3 && isGuaranteedNonNegative(args[2], exprTypes);
    case "nthDeriv":
      return args.length === 2 && isGuaranteedNonNegative(args[1], exprTypes);
    case "comb":
    case "perm":
      return (
        args.length === 2 &&
        isGuaranteedNonNegative(args[0], exprTypes) &&
        isGuaranteedNonNegative(args[1], exprTypes)
      );
    case "divmod": {
      if (args.length !== 2) return false;
      const rhs = unwrapGrouping(args[1]);
      return rhs.kind === "IntLit" && rhs.value !== 0n;
    }
    default:
      return false;
  }
}
