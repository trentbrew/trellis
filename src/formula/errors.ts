import type { Span } from './ir.js';

export const ZERO_SPAN: Span = { start: 0, end: 0 };

export function span(start: number, end: number = start): Span {
  return { start, end };
}

/**
 * Raised failures: parse errors and budget exhaustion (Blood `fails { Error }`).
 * Runtime formula failures are values instead (`FormulaErr`).
 */
export class FormulaError extends Error {
  readonly kind: string;
  readonly span: Span;

  constructor(kind: string, message?: string, errorSpan: Span = ZERO_SPAN) {
    super(message ?? kind);
    this.name = 'FormulaError';
    this.kind = kind;
    this.span = errorSpan;
  }
}

/** Parse failure with a machine-readable kind and source byte span. */
export class ParseError extends FormulaError {
  constructor(message: string, kind: string = 'BadPrimary', errorSpan: Span = ZERO_SPAN) {
    super(kind, message, errorSpan);
    this.name = 'ParseError';
  }
}

/**
 * Runtime failure carried as a formula value (`Value.Err` in the Blood
 * reference). Propagates through operators and eager calls instead of
 * throwing, so lazy `$if` can ignore an untaken branch.
 */
export class FormulaErr {
  readonly kind: string;
  readonly name?: string;
  readonly span: Span;

  constructor(kind: string, errorSpan: Span = ZERO_SPAN, name?: string) {
    this.kind = kind;
    this.span = errorSpan;
    if (name !== undefined) this.name = name;
  }

  /** Blood `error_text`: `UnknownFunction("$name")` or the kind name. */
  get errorText(): string {
    return this.kind === 'UnknownFunction' && this.name !== undefined
      ? `UnknownFunction("${this.name}")`
      : this.kind;
  }

  get message(): string {
    return this.errorText;
  }

  toString(): string {
    return this.errorText;
  }

  toJSON(): { kind: string; name?: string; span: Span; message: string } {
    return {
      kind: this.kind,
      ...(this.name !== undefined ? { name: this.name } : {}),
      span: { start: this.span.start, end: this.span.end },
      message: this.errorText,
    };
  }
}

export function isFormulaErr(value: unknown): value is FormulaErr {
  return value instanceof FormulaErr;
}

export function formulaErr(
  kind: string,
  errorSpan: Span = ZERO_SPAN,
  name?: string,
): FormulaErr {
  return new FormulaErr(kind, errorSpan, name);
}

export function unknownFunction(name: string, callSpan: Span): FormulaErr {
  return new FormulaErr('UnknownFunction', callSpan, name);
}

export function errorKindName(kind: string): string {
  return kind;
}

export function errorText(error: FormulaErr | FormulaError | { kind: string; name?: string }): string {
  if (error instanceof FormulaErr) return error.errorText;
  if (error instanceof FormulaError) return error.kind;
  if (error.kind === 'UnknownFunction' && error.name !== undefined) {
    return `UnknownFunction("${error.name}")`;
  }
  return error.kind;
}
