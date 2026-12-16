export enum TokenType {
  // Single-character delimiters & punctuation
  LEFT_PAREN = "LEFT_PAREN",       // (
  RIGHT_PAREN = "RIGHT_PAREN",     // )
  LEFT_BRACE = "LEFT_BRACE",       // {
  RIGHT_BRACE = "RIGHT_BRACE",     // }
  LEFT_BRACKET = "LEFT_BRACKET",   // [
  RIGHT_BRACKET = "RIGHT_BRACKET", // ]
  COMMA = "COMMA",                 // ,
  DOT = "DOT",                     // .
  SEMICOLON = "SEMICOLON",         // ;
  COLON = "COLON",                 // :
  QUESTION = "QUESTION",           // ?
  UNDERLINE = "UNDERLINE",         // _
  QUESTION_QUESTION = "QUESTION_QUESTION", // ??
  QUESTION_DOT = "QUESTION_DOT",           // ?.

  // Multi-character delimiters & arrows
  THIN_ARROW = "THIN_ARROW",       // ->
  FAT_ARROW = "FAT_ARROW",         // =>

  // Mathematical & symbolic operators
  PLUS = "PLUS",                   // +
  MINUS = "MINUS",                 // -
  STAR = "STAR",                   // *
  STAR_STAR = "STAR_STAR",         // **
  SLASH = "SLASH",                 // /
  PERCENT = "PERCENT",             // %
  BANG = "BANG",                   // !
  NOT = "NOT",                     // ¬
  BACKSLASH = "BACKSLASH",         // \
  SQRT = "SQRT",                   // √
  NOT_IN = "NOT_IN",               // ∉
  EMPTY_SET = "EMPTY_SET",         // ∅

  // Bitwise operators
  AMP = "AMP",                     // &
  PIPE = "PIPE",                   // |
  CARET = "CARET",                 // ^
  TILDE = "TILDE",                 // ~
  LESS_LESS = "LESS_LESS",         // <<
  GREATER_GREATER = "GREATER_GREATER", // >>

  // Comparison & logical operators
  EQUAL = "EQUAL",                 // =
  EQUAL_EQUAL = "EQUAL_EQUAL",     // ==
  BANG_EQUAL = "BANG_EQUAL",       // !=
  TILDE_EQUAL = "TILDE_EQUAL",     // ~=
  LESS = "LESS",                   // <
  LESS_EQUAL = "LESS_EQUAL",       // <=
  GREATER = "GREATER",             // >
  GREATER_EQUAL = "GREATER_EQUAL", // >=
  AMP_AMP = "AMP_AMP",             // &&
  PIPE_PIPE = "PIPE_PIPE",         // ||

  // Compound assignation operators
  PLUS_EQUAL = "PLUS_EQUAL",       // +=
  MINUS_EQUAL = "MINUS_EQUAL",     // -=
  STAR_EQUAL = "STAR_EQUAL",       // *=
  STAR_STAR_EQUAL = "STAR_STAR_EQUAL", // **=
  SLASH_EQUAL = "SLASH_EQUAL",     // /=
  PERCENT_EQUAL = "PERCENT_EQUAL", // %=
  AMP_EQUAL = "AMP_EQUAL",         // &=
  PIPE_EQUAL = "PIPE_EQUAL",       // |=
  CARET_EQUAL = "CARET_EQUAL",     // ^=

  // Update operators
  PLUS_PLUS = "PLUS_PLUS",         // ++
  MINUS_MINUS = "MINUS_MINUS",     // --

  // Word operators
  DIV = "DIV",                     // div
  CROSS = "CROSS",                 // cross
  INTER = "INTER",                 // inter
  UNION = "UNION",                 // union
  IN = "IN",                       // in
  WITHIN = "WITHIN",               // within, ±

  // Declaration & control-flow keywords
  IMPORT = "IMPORT",
  PUBLIC = "PUBLIC",
  PRIVATE = "PRIVATE",
  STRUCT = "STRUCT",
  TRAIT = "TRAIT",
  ENUM = "ENUM",
  MUTATING = "MUTATING",
  STATIC = "STATIC",
  WITH = "WITH",
  FUNC = "FUNC",
  INOUT = "INOUT",
  LET = "LET",
  CONST = "CONST",
  RETURN = "RETURN",
  BREAK = "BREAK",
  CONTINUE = "CONTINUE",
  IF = "IF",
  ELSE = "ELSE",
  WHILE = "WHILE",
  FOR = "FOR",
  MATCH = "MATCH",
  TRUE = "TRUE",
  FALSE = "FALSE",
  NONE = "NONE",
  THIS = "THIS",
  TO = "TO",
  UNTIL = "UNTIL",
  BY = "BY",
  TRY = "TRY",
  CATCH = "CATCH",
  FINALLY = "FINALLY",
  THROW = "THROW",
  THROWS = "THROWS",

  // Built-in type keywords
  TYPE_BOOLEAN = "TYPE_BOOLEAN",
  TYPE_INT = "TYPE_INT",
  TYPE_BIGINT = "TYPE_BIGINT",
  TYPE_FLOAT = "TYPE_FLOAT",
  TYPE_DOUBLE = "TYPE_DOUBLE",
  TYPE_STRING = "TYPE_STRING",
  TYPE_VECTOR = "TYPE_VECTOR",
  TYPE_MATRIX = "TYPE_MATRIX",
  TYPE_COMPLEX = "TYPE_COMPLEX",
  TYPE_LIST = "TYPE_LIST",
  TYPE_SET = "TYPE_SET",
  TYPE_DEQUE = "TYPE_DEQUE",
  TYPE_HEAP = "TYPE_HEAP",
  TYPE_MAP = "TYPE_MAP",
  TYPE_VOID = "TYPE_VOID",

  // Literals & identifiers
  IDENT = "IDENT",
  INT_LIT = "INT_LIT",
  FLOAT_LIT = "FLOAT_LIT",
  COMPLEX_LIT = "COMPLEX_LIT",
  STRING_LIT = "STRING_LIT",

  EOF = "EOF",
}

export interface Token {
  readonly type: TokenType;
  readonly lexeme: string;
  readonly line: number;
  readonly column: number;
  readonly docComment?: string;
}

export const KEYWORDS: ReadonlyMap<string, TokenType> = new Map<string, TokenType>(Object.entries({
  // Word operators
  div: TokenType.DIV,
  cross: TokenType.CROSS,
  inter: TokenType.INTER,
  union: TokenType.UNION,
  in: TokenType.IN,
  within: TokenType.WITHIN,

  // Keywords
  import: TokenType.IMPORT,
  public: TokenType.PUBLIC,
  private: TokenType.PRIVATE,
  struct: TokenType.STRUCT,
  trait: TokenType.TRAIT,
  enum: TokenType.ENUM,
  mutating: TokenType.MUTATING,
  static: TokenType.STATIC,
  with: TokenType.WITH,
  func: TokenType.FUNC,
  inout: TokenType.INOUT,
  let: TokenType.LET,
  const: TokenType.CONST,
  return: TokenType.RETURN,
  break: TokenType.BREAK,
  continue: TokenType.CONTINUE,
  if: TokenType.IF,
  else: TokenType.ELSE,
  while: TokenType.WHILE,
  for: TokenType.FOR,
  match: TokenType.MATCH,
  try: TokenType.TRY,
  catch: TokenType.CATCH,
  finally: TokenType.FINALLY,
  throw: TokenType.THROW,
  throws: TokenType.THROWS,
  true: TokenType.TRUE,
  false: TokenType.FALSE,
  None: TokenType.NONE,
  this: TokenType.THIS,
  to: TokenType.TO,
  until: TokenType.UNTIL,
  by: TokenType.BY,
  _: TokenType.UNDERLINE,

  // Types
  Boolean: TokenType.TYPE_BOOLEAN,
  Int: TokenType.TYPE_INT,
  BigInt: TokenType.TYPE_BIGINT,
  Float: TokenType.TYPE_FLOAT,
  Double: TokenType.TYPE_DOUBLE,
  String: TokenType.TYPE_STRING,
  Vector: TokenType.TYPE_VECTOR,
  Matrix: TokenType.TYPE_MATRIX,
  Complex: TokenType.TYPE_COMPLEX,
  List: TokenType.TYPE_LIST,
  Set: TokenType.TYPE_SET,
  Deque: TokenType.TYPE_DEQUE,
  Heap: TokenType.TYPE_HEAP,
  Map: TokenType.TYPE_MAP,
  Void: TokenType.TYPE_VOID,
}));
