import { isFormulaErr } from './errors.js';
import { numberToString } from './value.js';

/**
 * Qualified dependency keys collected during tracked evaluation:
 * `record.<path>`, `request.<path>`, `link:<id>.<path>`.
 */
export class Deps {
  private readonly refs = new Set<string>();

  add(key: string): void {
    this.refs.add(key);
  }

  get len(): number {
    return this.refs.size;
  }

  has(key: string): boolean {
    return this.refs.has(key);
  }

  keys(): string[] {
    return Array.from(this.refs);
  }

  [Symbol.iterator](): Iterator<string> {
    return this.refs[Symbol.iterator]();
  }
}

export function makeDeps(): Deps {
  return new Deps();
}

export interface EvalContextV1 {
  record: Record<string, unknown>;
  request?: Record<string, unknown>;
  /** Hydrated cross-node records read by `$get` (keys are string ids). */
  links?: Record<string, unknown>;
}

/** Internal environment with lambda-local bindings. */
export interface EvalEnv {
  record: Record<string, unknown>;
  request: Record<string, unknown>;
  links: Record<string, unknown>;
  locals: Record<string, unknown>;
}

export function makeEnv(ctx: EvalContextV1): EvalEnv {
  return {
    record: ctx.record ?? {},
    request: ctx.request ?? {},
    links: ctx.links ?? {},
    locals: {},
  };
}

export function withLocal(env: EvalEnv, name: string, value: unknown): EvalEnv {
  return {
    record: env.record,
    request: env.request,
    links: env.links,
    locals: { ...env.locals, [name]: value },
  };
}

/**
 * Missing (`undefined`) values become `null`. Single-element lists are NOT
 * unwrapped here; unwrap happens only at coercion boundaries (ADR 0072).
 */
export function normalizeValue(value: unknown): unknown {
  return value === undefined ? null : value;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function lookupKey(value: unknown, key: string): unknown {
  if (isFormulaErr(value)) return value;
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  if (!hasOwn(obj, key)) return null;
  return normalizeValue(obj[key]);
}

export function splitPath(raw: string): string[] {
  return raw.split('.');
}

export function depKey(scope: 'record' | 'request', path: string[]): string {
  let out = scope;
  for (const part of path) out += '.' + part;
  return out;
}

/** Resolve a field path against locals (record scope only), record or request. */
export function resolveField(
  ctx: EvalContextV1,
  path: string[],
  scope: 'record' | 'request',
  locals: Record<string, unknown> = {},
): unknown {
  const first = path[0] ?? '';
  if (scope === 'record' && hasOwn(locals, first)) {
    let cur = normalizeValue(locals[first]);
    for (let i = 1; i < path.length; i++) {
      cur = lookupKey(cur, path[i]!);
    }
    return cur;
  }
  const root = scope === 'request' ? (ctx.request ?? {}) : (ctx.record ?? {});
  let cur: unknown = root;
  for (const key of path) {
    cur = lookupKey(cur, key);
  }
  return cur;
}

export function lookupPath(root: unknown, path: string): unknown {
  if (path.length === 0) return normalizeValue(root);
  let cur: unknown = root;
  for (const key of splitPath(path)) {
    cur = lookupKey(cur, key);
  }
  return cur;
}

/** Link id text from a formula value (Blood `link_id_text`). */
export function linkIdText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return numberToString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) {
    return value.length === 1 ? linkIdText(value[0]) : undefined;
  }
  if (value !== null && typeof value === 'object' && !isFormulaErr(value)) {
    const obj = value as Record<string, unknown>;
    if (hasOwn(obj, '@id') && typeof obj['@id'] === 'string') return obj['@id'];
  }
  return undefined;
}

/** Pure JSON-LD reference: an object whose only member is a string `@id`. */
export function refIdOf(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || isFormulaErr(value)) {
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 1 && keys[0] === '@id' && typeof obj['@id'] === 'string') {
    return obj['@id'];
  }
  return undefined;
}

type DepSink = { add(key: string): unknown };

function recordLinkDep(deps: DepSink, id: string, parts: string[], from: number): void {
  let key = `link:${id}`;
  for (let i = from; i < parts.length; i++) key += '.' + parts[i];
  deps.add(key);
}

export function lookupLink(
  ctx: EvalContextV1,
  id: string,
  path: string,
  deps: DepSink,
): unknown {
  const parts = path.length === 0 ? [] : splitPath(path);
  recordLinkDep(deps, id, parts, 0);
  const links = ctx.links ?? {};
  if (!hasOwn(links, id)) return null;
  let cur: unknown = normalizeValue(links[id]);
  for (let i = 0; i < parts.length; i++) {
    cur = lookupKey(cur, parts[i]!);
    if (i + 1 < parts.length) {
      const rid = refIdOf(cur);
      if (rid !== undefined) {
        recordLinkDep(deps, rid, parts, i + 1);
        cur = hasOwn(links, rid) ? normalizeValue(links[rid]) : null;
      }
    }
  }
  return cur;
}

/** Resolve a qualified dependency key against the context (Blood `resolve_dep`). */
export function resolveDep(ctx: EvalContextV1, key: string): unknown {
  if (key.startsWith('record.')) {
    return resolveField(ctx, splitPath(key.slice(7)), 'record');
  }
  if (key.startsWith('request.')) {
    return resolveField(ctx, splitPath(key.slice(8)), 'request');
  }
  if (key.startsWith('link:')) {
    const rest = key.slice(5);
    const dot = rest.indexOf('.');
    if (dot >= 0) {
      return lookupLink(ctx, rest.slice(0, dot), rest.slice(dot + 1), new Set());
    }
    return lookupLink(ctx, rest, '', new Set());
  }
  return null;
}
