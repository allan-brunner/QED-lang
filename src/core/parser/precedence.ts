import { Token, TokenType } from "../token.js";

export enum Precedence {
    LOGIC_OR = 1,
    LOGIC_AND = 2,
    EQUALITY = 3,
    ORDER = 4,
    BITWISE_OR = 5,
    BITWISE_XOR = 6,
    BITWISE_AND = 7,
    SHIFT = 8,
    ADDITIVE = 9,
    MULTIPLICATIVE = 10,
    UNARY = 11,
    IMPLICIT_MUL = 12,
    POWER = 13,
}

export interface BinaryOpInfo {
    readonly token: Token;
    readonly tokenCount: 0 | 1 | 2;
    readonly prec: Precedence;
    readonly rightAssoc?: boolean;
}

export const COMPOUND_ASSIGN_SINGLE: Partial<
    Record<TokenType, { readonly type: TokenType; readonly lexeme: string }>
> = {
    [TokenType.PLUS_EQUAL]: { type: TokenType.PLUS, lexeme: "+" },
    [TokenType.MINUS_EQUAL]: { type: TokenType.MINUS, lexeme: "-" },
    [TokenType.STAR_EQUAL]: { type: TokenType.STAR, lexeme: "*" },
    [TokenType.SLASH_EQUAL]: { type: TokenType.SLASH, lexeme: "/" },
    [TokenType.PERCENT_EQUAL]: { type: TokenType.PERCENT, lexeme: "%" },
    [TokenType.STAR_STAR_EQUAL]: { type: TokenType.STAR_STAR, lexeme: "**" },
    [TokenType.AMP_EQUAL]: { type: TokenType.AMP, lexeme: "&" },
    [TokenType.PIPE_EQUAL]: { type: TokenType.PIPE, lexeme: "|" },
    [TokenType.CARET_EQUAL]: { type: TokenType.CARET, lexeme: "^" },
};

export const SINGLE_OVERLOADABLE_OPS = new Set<TokenType>([
    TokenType.PLUS,
    TokenType.MINUS,
    TokenType.STAR,
    TokenType.SLASH,
    TokenType.DIV,
    TokenType.PERCENT,
    TokenType.STAR_STAR,
    TokenType.CROSS,
    TokenType.UNION,
    TokenType.INTER,
    TokenType.BACKSLASH,
    TokenType.AMP,
    TokenType.PIPE,
    TokenType.CARET,
    TokenType.TILDE,
    TokenType.BANG,
    TokenType.EQUAL_EQUAL,
    TokenType.BANG_EQUAL,
    TokenType.TILDE_EQUAL,
]);