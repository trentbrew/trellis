import { FormulaErr, isFormulaErr } from './errors.js';

/**
 * Coercion and formatting helpers mirroring Blood `formula.blood`
 * (§4.2 coercion table, §4.3 JS number formatting).
 */

/** JS number formatting used by `valueToString`. */
export function numberToString(n: number): string {
  if (Number.isNaN(n)) return 'NaN';
  if (n === Infinity) return 'Infinity';
  if (n === -Infinity) return '-Infinity';
  if (n === 0) return '0';
  return String(n);
}

/** Recursively peel single-element lists (`[x]` → `x`, `[[x]]` → `x`). */
export function unwrapSingle(value: unknown): unknown {
  let cur = value;
  while (Array.isArray(cur) && cur.length === 1) {
    cur = cur[0];
  }
  return cur;
}

const NUMERIC_STRING_RE = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|Infinity)$/;

/** JS-style numeric coercion (Blood `to_number`). No hex literals. */
export function toNumber(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return 0;
    if (!NUMERIC_STRING_RE.test(trimmed)) return NaN;
    return Number(trimmed);
  }
  if (Array.isArray(value)) {
    if (value.length === 1) return toNumber(value[0]);
    return NaN;
  }
  return NaN;
}

/** JS-style string coercion used for display and `$concat` (Blood `value_to_str`). */
export function valueToString(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return numberToString(value);
  if (typeof value === 'string') return value;
  if (isFormulaErr(value)) return `Err(${value.errorText})`;
  if (Array.isArray(value)) {
    return value.length === 1 ? valueToString(value[0]) : '[list]';
  }
  if (typeof value === 'object') return '[object]';
  return String(value);
}

/** Truthiness (Blood `is_truthy`). `Err` is falsy. */
export function truthy(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
  if (typeof value === 'string') return value.length !== 0;
  if (isFormulaErr(value)) return false;
  if (Array.isArray(value)) {
    return value.length === 1 ? truthy(value[0]) : true;
  }
  return true;
}

/** Strict equality after single-list unwrap (Blood `strict_eq`). */
export function strictEq(a: unknown, b: unknown): boolean {
  const x = unwrapSingle(a);
  const y = unwrapSingle(b);
  if (x === null || x === undefined) return y === null || y === undefined;
  if (typeof x === 'boolean') return typeof y === 'boolean' && x === y;
  if (typeof x === 'number') return typeof y === 'number' && x === y;
  if (typeof x === 'string') return typeof y === 'string' && x === y;
  return false;
}

/** Compare two strings by UTF-8 bytes (Blood `str_cmp`). */
export function compareStringsBytes(a: string, b: string): number {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  const n = Math.min(ea.length, eb.length);
  for (let i = 0; i < n; i++) {
    if (ea[i]! < eb[i]!) return -1;
    if (ea[i]! > eb[i]!) return 1;
  }
  if (ea.length < eb.length) return -1;
  if (ea.length > eb.length) return 1;
  return 0;
}

export function isErrValue(value: unknown): value is FormulaErr {
  return isFormulaErr(value);
}
