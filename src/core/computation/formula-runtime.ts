/**
 * Formula-core bridge for kernel/query/rollup consumers (ADR 0072).
 *
 * The formula core only ships the frozen v1 builtins plus an opt-in list
 * overlay. Kernel consumers also historically used helper functions ($len,
 * $lower, $trim, ...). They live here as a host registry overlay so every
 * surface evaluates through the one formula parser/evaluator/value model.
 */

import type { Atom } from '../store/eav-store.js';
import {
  FormulaCache,
  FormulaErr,
  Registry,
  createRegistry,
  evaluateTracked,
  inspect,
  isFormulaErr,
  parse,
  toNumber,
  truthy,
  valueToString,
  strictEq,
} from '../../formula/index.js';
import type {
  CachedFormulaResult,
  DialectTag,
  EvalContextV1,
  LimitsInput,
} from '../../formula/index.js';

function arg(vals: unknown[], index: number): unknown {
  return index < vals.length ? vals[index] : null;
}

const LEGACY_BUILTINS: Array<[string, (vals: unknown[]) => unknown]> = [
  [
    '$len',
    (vals) => {
      const v = arg(vals, 0);
      if (typeof v === 'string') return v.length;
      if (Array.isArray(v)) return v.length;
      return 0;
    },
  ],
  ['$lower', (vals) => String(arg(vals, 0) ?? '').toLowerCase()],
  ['$upper', (vals) => String(arg(vals, 0) ?? '').toUpperCase()],
  ['$trim', (vals) => String(arg(vals, 0) ?? '').trim()],
  ['$now', () => new Date().toISOString()],
  ['$uuid', () => crypto.randomUUID()],
  ['$mod', (vals) => toNumber(arg(vals, 0)) % toNumber(arg(vals, 1))],
  ['$ne', (vals) => !strictEq(arg(vals, 0), arg(vals, 1))],
  ['$gte', (vals) => toNumber(arg(vals, 0)) >= toNumber(arg(vals, 1))],
  ['$lt', (vals) => toNumber(arg(vals, 0)) < toNumber(arg(vals, 1))],
  ['$lte', (vals) => toNumber(arg(vals, 0)) <= toNumber(arg(vals, 1))],
  ['$and', (vals) => vals.every((v) => truthy(v))],
  ['$or', (vals) => vals.some((v) => truthy(v))],
  ['$not', (vals) => !truthy(arg(vals, 0))],
  [
    '$coalesce',
    (vals) => {
      for (const v of vals) {
        if (v !== null && v !== undefined && !isFormulaErr(v)) return v;
      }
      return null;
    },
  ],
  [
    '$contains',
    (vals) => String(arg(vals, 0) ?? '').includes(String(arg(vals, 1) ?? '')),
  ],
  [
    '$startsWith',
    (vals) =>
      String(arg(vals, 0) ?? '').startsWith(String(arg(vals, 1) ?? '')),
  ],
  [
    '$endsWith',
    (vals) => String(arg(vals, 0) ?? '').endsWith(String(arg(vals, 1) ?? '')),
  ],
  [
    '$matches',
    (vals) => new RegExp(String(arg(vals, 1) ?? '')).test(String(arg(vals, 0) ?? '')),
  ],
];

function collectNumbers(value: unknown, out: number[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectNumbers(item, out);
  } else if (value !== null && value !== undefined) {
    out.push(toNumber(value));
  }
}

const ROLLUP_BUILTINS: Array<[string, (vals: unknown[]) => unknown]> = [
  [
    '$median',
    (vals) => {
      const nums: number[] = [];
      collectNumbers(arg(vals, 0), nums);
      if (nums.length === 0) return null;
      const sorted = [...nums].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 === 0
        ? (sorted[mid - 1]! + sorted[mid]!) / 2
        : sorted[mid]!;
    },
  ],
  [
    '$mode',
    (vals) => {
      const nums: number[] = [];
      collectNumbers(arg(vals, 0), nums);
      if (nums.length === 0) return null;
      const freq = new Map<number, number>();
      for (const n of nums) freq.set(n, (freq.get(n) ?? 0) + 1);
      let best = nums[0]!;
      let bestCount = 0;
      for (const [n, count] of freq) {
        if (count > bestCount) {
          best = n;
          bestCount = count;
        }
      }
      return best;
    },
  ],
];

/** Registry with frozen v1 + list overlay + legacy kernel helper functions. */
export function createKernelRegistry(): Registry {
  const registry = createRegistry();
  for (const [name, fn] of LEGACY_BUILTINS) registry.register(name, (vals) => fn(vals));
  registry.registerLists();
  return registry;
}

/** Registry for rollup formulas: kernel registry plus median/mode helpers. */
export function createRollupRegistry(): Registry {
  const registry = createKernelRegistry();
  for (const [name, fn] of ROLLUP_BUILTINS) {
    if (!registry.has(name)) registry.register(name, (vals) => fn(vals));
  }
  return registry;
}

const kernelRegistry = createKernelRegistry();
const rollupRegistry = createRollupRegistry();
const defaultCache = new FormulaCache();

export function getKernelRegistry(): Registry {
  return kernelRegistry;
}

export function getRollupRegistry(): Registry {
  return rollupRegistry;
}

export function getFormulaCache(): FormulaCache {
  return defaultCache;
}

/** Pick a dialect for user-authored query/field formulas. */
export function detectDialect(expr: string): DialectTag {
  // A `@field` outside a string is pb-compat; everything else is kernel-fn.
  let quote = '';
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i]!;
    if (quote) {
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === '@') return 'pb-compat';
  }
  return 'kernel-fn';
}

export interface KernelFormulaOptions {
  dialect?: DialectTag;
  request?: Record<string, unknown>;
  links?: Record<string, unknown>;
  cache?: FormulaCache;
  registry?: Registry;
  limits?: LimitsInput;
}

export function makeFormulaContext(
  record: Record<string, unknown>,
  options: KernelFormulaOptions = {},
): EvalContextV1 {
  const ctx: EvalContextV1 = { record };
  if (options.request !== undefined) ctx.request = options.request;
  if (options.links !== undefined) ctx.links = options.links;
  return ctx;
}

/** Evaluate a kernel formula through the tracked formula core. */
export function evaluateKernelFormulaTracked(
  expr: string,
  record: Record<string, unknown>,
  options: KernelFormulaOptions = {},
): { value: unknown; deps: string[]; cached: boolean } {
  const dialect = options.dialect ?? detectDialect(expr);
  const cache = options.cache ?? defaultCache;
  const ctx = makeFormulaContext(record, options);
  const result: CachedFormulaResult = cache.evaluateTracked(expr, dialect, ctx, {
    registry: options.registry ?? kernelRegistry,
    limits: options.limits,
  });
  return { value: result.value, deps: result.deps.keys(), cached: result.cached };
}

export function evaluateKernelFormula(
  expr: string,
  record: Record<string, unknown>,
  options: KernelFormulaOptions = {},
): unknown {
  return evaluateKernelFormulaTracked(expr, record, options).value;
}

/** Evaluate a rollup formula with the rollup registry. */
export function evaluateRollupFormulaTracked(
  expr: string,
  record: Record<string, unknown>,
  links: Record<string, unknown>,
  options: KernelFormulaOptions = {},
): { value: unknown; deps: string[]; cached: boolean } {
  return evaluateKernelFormulaTracked(expr, record, {
    ...options,
    dialect: 'kernel-fn',
    links,
    registry: options.registry ?? rollupRegistry,
  });
}

/** Formula result -> stored Atom value (legacy boundary semantics). */
export function formulaValueToAtom(value: unknown): Atom {
  if (isFormulaErr(value)) return '';
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : '';
  }
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export { FormulaErr, parse, evaluateTracked, inspect, valueToString };
