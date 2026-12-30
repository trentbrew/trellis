import type { EvalContextV1 } from './context.js';
import { lookupPath } from './context.js';
import {
  strictEq,
  toNumber,
  truthy,
  valueToString,
} from './value.js';

export type BuiltinFn = (args: unknown[], ctx: EvalContextV1) => unknown;

export interface Builtin {
  fn: BuiltinFn;
  cost: number;
}

function argVal(vals: unknown[], i: number): unknown {
  return i < vals.length ? vals[i] : null;
}

function collectNumbers(v: unknown, out: number[]): void {
  if (Array.isArray(v)) {
    for (const x of v) collectNumbers(x, out);
  } else if (v === null || v === undefined) {
    // skipped
  } else {
    out.push(toNumber(v));
  }
}

// ─────────────────────────── frozen v1 builtins ───────────────────────────

const v1Add: BuiltinFn = (vals) => {
  let s = 0;
  for (const v of vals) s += toNumber(v);
  return s;
};

const v1Sub: BuiltinFn = (vals) => toNumber(argVal(vals, 0)) - toNumber(argVal(vals, 1));

const v1Mul: BuiltinFn = (vals) => {
  let p = 1;
  for (const v of vals) p *= toNumber(v);
  return p;
};

const v1Div: BuiltinFn = (vals) => toNumber(argVal(vals, 0)) / toNumber(argVal(vals, 1));

const v1If: BuiltinFn = (vals) =>
  truthy(argVal(vals, 0)) ? argVal(vals, 1) : argVal(vals, 2);

const v1Gt: BuiltinFn = (vals) => toNumber(argVal(vals, 0)) > toNumber(argVal(vals, 1));

const v1Eq: BuiltinFn = (vals) => strictEq(argVal(vals, 0), argVal(vals, 1));

const v1Round: BuiltinFn = (vals) => {
  const d = toNumber(argVal(vals, 1));
  const factor = Math.pow(10, d);
  const scaled = toNumber(argVal(vals, 0)) * factor;
  // JS Math.round: half toward +infinity.
  return Math.floor(scaled + 0.5) / factor;
};

const v1Concat: BuiltinFn = (vals) => vals.map(valueToString).join('');

// ─────────────────────────── list extensions (host overlay) ───────────────────────────

const extSum: BuiltinFn = (vals) => {
  const nums: number[] = [];
  collectNumbers(argVal(vals, 0), nums);
  let s = 0;
  for (const n of nums) s += n;
  return s;
};

const extCount: BuiltinFn = (vals) => {
  const v = argVal(vals, 0);
  if (Array.isArray(v)) return v.length;
  if (v === null || v === undefined) return 0;
  return 1;
};

const extAvg: BuiltinFn = (vals) => {
  const nums: number[] = [];
  collectNumbers(argVal(vals, 0), nums);
  if (nums.length === 0) return NaN;
  let s = 0;
  for (const n of nums) s += n;
  return s / nums.length;
};

const extMin: BuiltinFn = (vals) => {
  const nums: number[] = [];
  collectNumbers(argVal(vals, 0), nums);
  if (nums.length === 0) return null;
  let m = nums[0]!;
  for (let i = 1; i < nums.length; i++) {
    if (nums[i]! < m) m = nums[i]!;
  }
  return m;
};

const extMax: BuiltinFn = (vals) => {
  const nums: number[] = [];
  collectNumbers(argVal(vals, 0), nums);
  if (nums.length === 0) return null;
  let m = nums[0]!;
  for (let i = 1; i < nums.length; i++) {
    if (nums[i]! > m) m = nums[i]!;
  }
  return m;
};

const extAt: BuiltinFn = (vals) => {
  const rawIdx = toNumber(argVal(vals, 1));
  const idx = Number.isFinite(rawIdx) ? Math.trunc(rawIdx) : NaN;
  const list = argVal(vals, 0);
  if (Array.isArray(list) && idx >= 0 && idx < list.length) return list[idx];
  return null;
};

const extIn: BuiltinFn = (vals) => {
  const needle = argVal(vals, 0);
  const list = argVal(vals, 1);
  if (Array.isArray(list)) {
    for (const x of list) if (strictEq(needle, x)) return true;
  }
  return false;
};

const extPluck: BuiltinFn = (vals) => {
  const fieldV = argVal(vals, 1);
  const field = typeof fieldV === 'string' ? fieldV : '';
  const list = argVal(vals, 0);
  if (Array.isArray(list)) return list.map((x) => lookupPath(x, field));
  if (list === null || list === undefined) return [];
  return [lookupPath(list, field)];
};

const extJoin: BuiltinFn = (vals) => {
  const sepV = argVal(vals, 1);
  const sep = typeof sepV === 'string' ? sepV : '';
  const list = argVal(vals, 0);
  if (Array.isArray(list)) return list.map(valueToString).join(sep);
  if (list === null || list === undefined) return '';
  return valueToString(list);
};

const extMap: BuiltinFn = (vals) => {
  if (vals.length >= 2) return extPluck(vals, {} as EvalContextV1);
  return argVal(vals, 0);
};

const extFilter: BuiltinFn = (vals) => {
  const fieldV = argVal(vals, 1);
  const field = typeof fieldV === 'string' ? fieldV : '';
  const list = argVal(vals, 0);
  if (Array.isArray(list)) return list.filter((x) => truthy(lookupPath(x, field)));
  if (list === null || list === undefined) return [];
  return truthy(lookupPath(list, field)) ? [list] : [];
};

const extAny: BuiltinFn = (vals) => {
  const fieldV = argVal(vals, 1);
  const field = typeof fieldV === 'string' ? fieldV : '';
  const list = argVal(vals, 0);
  if (Array.isArray(list)) return list.some((x) => truthy(lookupPath(x, field)));
  if (list === null || list === undefined) return false;
  return truthy(lookupPath(list, field));
};

const extAll: BuiltinFn = (vals) => {
  const fieldV = argVal(vals, 1);
  const field = typeof fieldV === 'string' ? fieldV : '';
  const list = argVal(vals, 0);
  if (Array.isArray(list)) return list.every((x) => truthy(lookupPath(x, field)));
  if (list === null || list === undefined) return true;
  return truthy(lookupPath(list, field));
};

const V1_ENTRIES: Array<[string, BuiltinFn]> = [
  ['$add', v1Add],
  ['$sub', v1Sub],
  ['$mul', v1Mul],
  ['$div', v1Div],
  ['$if', v1If],
  ['$gt', v1Gt],
  ['$eq', v1Eq],
  ['$round', v1Round],
  ['$concat', v1Concat],
];

const LIST_ENTRIES: Array<[string, BuiltinFn]> = [
  ['$sum', extSum],
  ['$avg', extAvg],
  ['$min', extMin],
  ['$max', extMax],
  ['$count', extCount],
  ['$at', extAt],
  ['$in', extIn],
  ['$pluck', extPluck],
  ['$join', extJoin],
  ['$map', extMap],
  ['$filter', extFilter],
  ['$any', extAny],
  ['$all', extAll],
];

export const V1_BUILTIN_NAMES: string[] = V1_ENTRIES.map(([name]) => name);

/** Versioned builtin registry: frozen v1 plus a non-shadowing host overlay. */
export class Registry {
  private readonly v1 = new Map<string, Builtin>();
  private readonly host = new Map<string, Builtin>();

  constructor() {
    for (const [name, fn] of V1_ENTRIES) {
      this.v1.set(name, { fn, cost: 1 });
    }
  }

  has(name: string): boolean {
    return this.v1.has(name) || this.host.has(name);
  }

  /** Host names cannot shadow a v1 name or an existing host name. */
  register(name: string, fn: BuiltinFn): boolean {
    return this.registerCost(name, fn, 1);
  }

  registerCost(name: string, fn: BuiltinFn, cost: number): boolean {
    if (this.v1.has(name) || this.host.has(name)) return false;
    this.host.set(name, { fn, cost });
    return true;
  }

  /** Install the optional list helpers (`$sum` ... `$map`/`$filter`/`$any`/`$all`). */
  registerLists(): void {
    for (const [name, fn] of LIST_ENTRIES) {
      this.register(name, fn);
    }
  }

  // Snake-case aliases matching the Blood API names.
  register_cost(name: string, fn: BuiltinFn, cost: number): boolean {
    return this.registerCost(name, fn, cost);
  }

  register_lists(): void {
    this.registerLists();
  }

  lookup(name: string): Builtin | undefined {
    return this.host.get(name) ?? this.v1.get(name);
  }
}

export function createRegistry(): Registry {
  return new Registry();
}

export function registerLists(registry: Registry = new Registry()): Registry {
  registry.registerLists();
  return registry;
}

/** Legacy helper retained for callers that called it directly. */
export function callBuiltin(
  name: string,
  argNodes: import('./ir.js').ExprNode[],
  ctx: EvalContextV1,
  evalChild: (n: import('./ir.js').ExprNode) => unknown,
): unknown {
  const registry = createRegistry();
  const builtin = registry.lookup(name);
  if (!builtin) {
    throw new Error(`Unknown function: ${name}`);
  }
  const args = argNodes.map((n) => evalChild(n));
  return builtin.fn(args, ctx);
}
