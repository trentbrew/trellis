/** Canonical IR for formula-core v1 (ADR 0059, amended by ADR 0072). */

export type BinOp = '+' | '-' | '*' | '/';

export type CmpOp = '==' | '!=' | '<' | '<=' | '>' | '>=';

export type Scope = 'record' | 'request';

export interface Span {
  /** Inclusive UTF-8 byte offset into the source expression. */
  start: number;
  /** Exclusive UTF-8 byte offset into the source expression. */
  end: number;
}

export type ExprNode =
  | { kind: 'number'; value: number }
  | { kind: 'null' }
  | { kind: 'string'; value: string }
  | { kind: 'bool'; value: boolean }
  | { kind: 'field'; path: string[]; scope: Scope }
  | { kind: 'binop'; op: BinOp; left: ExprNode; right: ExprNode }
  | { kind: 'unary'; op: '-'; arg: ExprNode }
  | { kind: 'not'; arg: ExprNode }
  | { kind: 'cmp'; op: CmpOp; left: ExprNode; right: ExprNode }
  | { kind: 'and'; left: ExprNode; right: ExprNode }
  | { kind: 'or'; left: ExprNode; right: ExprNode }
  | { kind: 'lambda'; param: string; body: ExprNode }
  | { kind: 'call'; name: string; args: ExprNode[]; span?: Span };

export type DialectTag = 'kernel-fn' | 'cms-brace' | 'pb-compat';
