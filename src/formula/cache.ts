/**
 * Dependency-keyed formula cache (ADR 0072 slice 6).
 *
 * Caches parsed ASTs and tracked evaluations. Evaluation entries remember the
 * qualified dependency keys (`record.*`, `request.*`, `link:<id>.*`) reported
 * by `evaluateTracked` together with the value each key resolved to, so a hit
 * is only served when every recorded dependency still has the same value.
 * `invalidate(depKey)` drops entries explicitly (for example after a store
 * mutation notifies the cache).
 */

import type { DialectTag, ExprNode } from './ir.js';
import type { EvalContextV1 } from './context.js';
import { Deps, resolveDep } from './context.js';
import { parseWith } from './parse.js';
import { inspect } from './inspect.js';
import { evaluateTracked } from './evaluate.js';
import { isFormulaErr } from './errors.js';
import type { LimitsInput } from './limits.js';
import type { Registry } from './registry.js';

export interface FormulaCacheOptions {
  /** Upper bound on cached evaluations (oldest inserted evicted first). */
  maxEntries?: number;
  /** Upper bound on cached parsed ASTs. */
  maxAsts?: number;
}

export interface CachedFormulaResult {
  value: unknown;
  deps: Deps;
  /** True when served from the cache without re-evaluating. */
  cached: boolean;
}

interface CacheEntry {
  value: unknown;
  /** Dependency key -> resolved value fingerprint at evaluation time. */
  depValues: Array<[string, string]>;
}

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_MAX_ASTS = 4_000;
const registryIds = new WeakMap<Registry, number>();
let nextRegistryId = 1;

function registryKey(registry: Registry | undefined): number {
  if (!registry) return 0;
  let id = registryIds.get(registry);
  if (id === undefined) {
    id = nextRegistryId++;
    registryIds.set(registry, id);
  }
  return id;
}

function limitsKey(limits: LimitsInput | undefined): string {
  if (!limits) return '';
  const maxDepth = limits.maxDepth ?? limits.max_depth ?? '';
  const fuel = limits.fuel ?? '';
  return `${maxDepth}:${fuel}`;
}

/** Deterministic key for arbitrary resolved dependency values. */
export function stableValueKey(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '0';
    if (Number.isNaN(value)) return 'n:NaN';
    return `n:${String(value)}`;
  }
  if (typeof value === 'string') return `s:${JSON.stringify(value)}`;
  if (typeof value === 'boolean') return value ? 'b:1' : 'b:0';
  if (value instanceof Date) return `d:${value.toISOString()}`;
  if (isFormulaErr(value)) return `e:${value.kind}`;
  if (Array.isArray(value)) return `[${value.map(stableValueKey).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableValueKey(obj[k])}`).join(',')}}`;
  }
  return `x:${String(value)}`;
}

export interface FormulaCacheEvaluateOptions {
  registry?: Registry;
  limits?: LimitsInput;
}

export class FormulaCache {
  private readonly astCache = new Map<string, ExprNode>();
  private readonly entries = new Map<string, CacheEntry>();
  /** dependency key -> evaluation cache keys that read it */
  private readonly byDep = new Map<string, Set<string>>();
  private readonly maxEntries: number;
  private readonly maxAsts: number;

  constructor(options: FormulaCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxAsts = Math.max(1, options.maxAsts ?? DEFAULT_MAX_ASTS);
  }

  get parseSize(): number {
    return this.astCache.size;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Parse (and cache) an expression AST. */
  parse(expr: string, dialect: DialectTag, limits?: LimitsInput): ExprNode {
    const key = `${dialect}\0${limitsKey(limits)}\0${expr}`;
    const hit = this.astCache.get(key);
    if (hit) return hit;
    const ast = parseWith(expr, dialect, limits);
    this.astCache.set(key, ast);
    if (this.astCache.size > this.maxAsts) {
      const oldest = this.astCache.keys().next().value;
      if (oldest !== undefined) this.astCache.delete(oldest);
    }
    return ast;
  }

  /**
   * Evaluate a formula with tracked dependencies, reusing a previous result
   * only when every dependency it read still resolves to the same value.
   */
  evaluateTracked(
    expr: string,
    dialect: DialectTag,
    ctx: EvalContextV1,
    options: FormulaCacheEvaluateOptions = {},
  ): CachedFormulaResult {
    const ast = this.parse(expr, dialect, options.limits);
    const staticFields = inspect(ast).fields;
    const fingerprint = staticFields
      .map((f) => `${f.key}=${stableValueKey(resolveDep(ctx, f.key))}`)
      .join('|');
    const baseKey = [
      dialect,
      String(registryKey(options.registry)),
      limitsKey(options.limits),
      fingerprint,
      expr,
    ].join('\0');

    const hit = this.entries.get(baseKey);
    if (hit && this.entryStillValid(hit, ctx)) {
      const deps = new Deps();
      for (const [dep] of hit.depValues) deps.add(dep);
      return { value: hit.value, deps, cached: true };
    }
    if (hit) this.remove(baseKey);

    const { value, deps } = evaluateTracked(ast, ctx, {
      registry: options.registry,
      limits: options.limits,
    });
    const depKeys = deps.keys();
    const depValues: Array<[string, string]> = depKeys.map((dep) => [
      dep,
      stableValueKey(resolveDep(ctx, dep)),
    ]);
    this.entries.set(baseKey, { value, depValues });
    for (const dep of depKeys) {
      let set = this.byDep.get(dep);
      if (!set) {
        set = new Set();
        this.byDep.set(dep, set);
      }
      set.add(baseKey);
    }
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.remove(oldest);
    }
    return { value, deps, cached: false };
  }

  /** Evaluate without exposing dependency plumbing. */
  evaluate(
    expr: string,
    dialect: DialectTag,
    ctx: EvalContextV1,
    options: FormulaCacheEvaluateOptions = {},
  ): unknown {
    return this.evaluateTracked(expr, dialect, ctx, options).value;
  }

  /**
   * Invalidate every cached evaluation reading `depKey` or a descendant
   * (`depKey = "record"` clears all record fields, `"record.price"` clears
   * `record.price` and `record.price.*`).
   */
  invalidate(depKey: string): number {
    const toRemove = new Set<string>();
    for (const [dep, keys] of this.byDep) {
      if (dep === depKey || dep.startsWith(`${depKey}.`)) {
        for (const key of keys) toRemove.add(key);
      }
    }
    for (const key of toRemove) this.remove(key);
    return toRemove.size;
  }

  /** Drop parse and evaluation caches. */
  clear(): void {
    this.astCache.clear();
    this.entries.clear();
    this.byDep.clear();
  }

  private entryStillValid(entry: CacheEntry, ctx: EvalContextV1): boolean {
    for (const [dep, expected] of entry.depValues) {
      if (stableValueKey(resolveDep(ctx, dep)) !== expected) return false;
    }
    return true;
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    for (const [dep] of entry.depValues) {
      const set = this.byDep.get(dep);
      if (!set) continue;
      set.delete(key);
      if (set.size === 0) this.byDep.delete(dep);
    }
  }
}

export function createFormulaCache(options?: FormulaCacheOptions): FormulaCache {
  return new FormulaCache(options);
}
