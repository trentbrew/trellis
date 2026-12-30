import type { CmpOp, ExprNode } from './ir.js';
import {
  FormulaErr,
  FormulaError,
  isFormulaErr,
  unknownFunction,
  ZERO_SPAN,
} from './errors.js';
import {
  depKey,
  linkIdText,
  lookupLink,
  lookupPath,
  resolveField,
  withLocal,
  type Deps,
  type EvalContextV1,
  type EvalEnv,
  makeEnv,
} from './context.js';
import { makeDeps } from './context.js';
import {
  compareStringsBytes,
  strictEq,
  toNumber,
  truthy,
} from './value.js';
import {
  createRegistry,
  type Builtin,
  type Registry,
} from './registry.js';
import { resolveLimits, type LimitsInput } from './limits.js';

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !isFormulaErr(value)
  );
}

function isHigherOrderName(name: string): boolean {
  return (
    name === '$map' || name === '$filter' || name === '$any' || name === '$all'
  );
}

interface EvalState {
  registry: Registry;
  limits: { maxDepth: number; fuel: number };
  fuel: number;
  maxDepth: number;
  deps: Deps;
}

function spend(state: EvalState, depth: number): void {
  if (depth > state.limits.maxDepth) {
    throw new FormulaError('DepthExceeded', 'DepthExceeded', ZERO_SPAN);
  }
  if (state.fuel === 0) {
    throw new FormulaError('FuelExhausted', 'FuelExhausted', ZERO_SPAN);
  }
  state.fuel -= 1;
}

function charge(state: EvalState, builtin: Builtin): void {
  if (state.fuel < builtin.cost) {
    throw new FormulaError('FuelExhausted', 'FuelExhausted', ZERO_SPAN);
  }
  state.fuel -= builtin.cost;
}

function relBool(op: CmpOp, a: unknown, b: unknown): boolean {
  const x = unwrapForCompare(a);
  const y = unwrapForCompare(b);
  let order: number;
  if (typeof x === 'string' && typeof y === 'string') {
    order = compareStringsBytes(x, y);
  } else {
    const l = toNumber(a);
    const r = toNumber(b);
    if (l < r) order = -1;
    else if (l > r) order = 1;
    else if (l === r) order = 0;
    else order = 2;
  }
  if (order === 2) return false;
  switch (op) {
    case '<':
      return order < 0;
    case '<=':
      return order <= 0;
    case '>':
      return order > 0;
    case '>=':
      return order >= 0;
    case '==':
      return order === 0;
    case '!=':
      return order !== 0;
  }
}

/** Recursively unwrap single-element lists (Blood `unwrap_single`). */
function unwrapForCompare(value: unknown): unknown {
  let cur = value;
  while (Array.isArray(cur) && cur.length === 1) cur = cur[0];
  return cur;
}

function binArith(op: '+' | '-' | '*' | '/', a: unknown, b: unknown): unknown {
  if (isFormulaErr(a)) return a;
  if (isFormulaErr(b)) return b;
  const l = toNumber(a);
  const r = toNumber(b);
  switch (op) {
    case '+':
      return l + r;
    case '-':
      return l - r;
    case '*':
      return l * r;
    case '/':
      return l / r;
  }
}

function cmpEval(op: CmpOp, a: unknown, b: unknown): unknown {
  if (isFormulaErr(a)) return a;
  if (isFormulaErr(b)) return b;
  if (op === '==') return strictEq(a, b);
  if (op === '!=') return !strictEq(a, b);
  return relBool(op, a, b);
}

function evalListLambda(
  name: string,
  param: string,
  body: ExprNode,
  listValue: unknown,
  env: EvalEnv,
  state: EvalState,
  depth: number,
): unknown {
  const isMap = name === '$map';
  const isFilter = name === '$filter';
  const isAny = name === '$any';
  const items: unknown[] = Array.isArray(listValue)
    ? listValue
    : listValue === null || listValue === undefined
      ? []
      : [listValue];
  const out: unknown[] = [];
  for (const x of items) {
    const child = withLocal(env, param, x);
    const v = evalNodeIn(body, child, state, depth);
    if (isFormulaErr(v)) return v;
    if (isMap) {
      out.push(v);
    } else if (isFilter) {
      if (truthy(v)) out.push(x);
    } else if (isAny) {
      if (truthy(v)) return true;
    } else if (!truthy(v)) {
      return false;
    }
  }
  if (isMap || isFilter) return out;
  if (isAny) return false;
  return true;
}

function callBuiltin(
  name: string,
  args: ExprNode[],
  env: EvalEnv,
  state: EvalState,
  depth: number,
  callSpan: { start: number; end: number },
): unknown {
  if (name === '$if') {
    const cond =
      args.length > 0 ? evalNodeIn(args[0]!, env, state, depth) : null;
    if (isFormulaErr(cond)) return cond;
    if (truthy(cond)) {
      return args.length > 1 ? evalNodeIn(args[1]!, env, state, depth) : null;
    }
    return args.length > 2 ? evalNodeIn(args[2]!, env, state, depth) : null;
  }

  if (name === '$get') {
    const idv = args.length > 0 ? evalNodeIn(args[0]!, env, state, depth) : null;
    if (isFormulaErr(idv)) return idv;
    const pathv = args.length > 1 ? evalNodeIn(args[1]!, env, state, depth) : '';
    if (isFormulaErr(pathv)) return pathv;
    const pathText = typeof pathv === 'string' ? pathv : '';
    const idText = linkIdText(idv);
    if (idText === undefined) {
      if (isPlainObject(idv)) return lookupPath(idv, pathText);
      return null;
    }
    return lookupLink(env, idText, pathText, state.deps);
  }

  if (isHigherOrderName(name)) {
    const lamOpt = args.length > 1 ? args[1] : undefined;
    if (lamOpt !== undefined && lamOpt.kind === 'lambda') {
      const builtin = state.registry.lookup(name);
      if (builtin !== undefined) {
        charge(state, builtin);
        const listNode = args[0];
        const listValue =
          listNode !== undefined ? evalNodeIn(listNode, env, state, depth) : null;
        if (isFormulaErr(listValue)) return listValue;
        return evalListLambda(
          name,
          lamOpt.param,
          lamOpt.body,
          listValue,
          env,
          state,
          depth + 1,
        );
      }
    }
  }

  const vals: unknown[] = [];
  for (const arg of args) {
    vals.push(evalNodeIn(arg, env, state, depth));
  }
  for (const v of vals) {
    if (isFormulaErr(v)) return v;
  }

  const builtin = state.registry.lookup(name);
  if (builtin !== undefined) {
    charge(state, builtin);
    return builtin.fn(vals, env);
  }
  return unknownFunction(name, callSpan);
}

function evalNodeIn(
  node: ExprNode,
  env: EvalEnv,
  state: EvalState,
  depth: number,
): unknown {
  spend(state, depth);
  if (depth > state.maxDepth) state.maxDepth = depth;

  switch (node.kind) {
    case 'number':
      return node.value;
    case 'null':
      return null;
    case 'bool':
      return node.value;
    case 'string':
      return node.value;
    case 'field': {
      const first = node.path[0] ?? '';
      const isLocal = node.scope === 'record' && hasOwn(env.locals, first);
      if (!isLocal) {
        state.deps.add(depKey(node.scope, node.path));
      }
      return resolveField(env, node.path, node.scope, env.locals);
    }
    case 'unary': {
      const v = evalNodeIn(node.arg, env, state, depth + 1);
      if (isFormulaErr(v)) return v;
      return 0 - toNumber(v);
    }
    case 'binop': {
      const l = evalNodeIn(node.left, env, state, depth + 1);
      const r = evalNodeIn(node.right, env, state, depth + 1);
      return binArith(node.op, l, r);
    }
    case 'cmp': {
      const l = evalNodeIn(node.left, env, state, depth + 1);
      const r = evalNodeIn(node.right, env, state, depth + 1);
      return cmpEval(node.op, l, r);
    }
    case 'and': {
      const l = evalNodeIn(node.left, env, state, depth + 1);
      if (isFormulaErr(l)) return l;
      if (!truthy(l)) return false;
      const r = evalNodeIn(node.right, env, state, depth + 1);
      if (isFormulaErr(r)) return r;
      return truthy(r);
    }
    case 'or': {
      const l = evalNodeIn(node.left, env, state, depth + 1);
      if (isFormulaErr(l)) return l;
      if (truthy(l)) return true;
      const r = evalNodeIn(node.right, env, state, depth + 1);
      if (isFormulaErr(r)) return r;
      return truthy(r);
    }
    case 'not': {
      const v = evalNodeIn(node.arg, env, state, depth + 1);
      if (isFormulaErr(v)) return v;
      return !truthy(v);
    }
    case 'lambda':
      return new FormulaErr('LambdaNotCallable', ZERO_SPAN);
    case 'call':
      return callBuiltin(
        node.name,
        node.args,
        env,
        state,
        depth + 1,
        node.span ?? ZERO_SPAN,
      );
    default: {
      const _exhaustive: never = node;
      return _exhaustive;
    }
  }
}

function runEval(
  node: ExprNode,
  ctx: EvalContextV1,
  registry: Registry,
  limitsInput?: LimitsInput,
): {
  value: unknown;
  deps: Deps;
  fuelUsed: number;
  maxDepth: number;
} {
  const limits = resolveLimits(limitsInput);
  const deps = makeDeps();
  const state: EvalState = {
    registry,
    limits,
    fuel: limits.fuel,
    maxDepth: 0,
    deps,
  };
  const value = evalNodeIn(node, makeEnv(ctx), state, 0);
  return {
    value,
    deps,
    fuelUsed: limits.fuel - state.fuel,
    maxDepth: state.maxDepth,
  };
}

export interface EvaluateOptions {
  registry?: Registry;
  limits?: LimitsInput;
}

function splitOptions(
  optionsOrRegistry?: EvaluateOptions | Registry,
): { registry: Registry; limits?: LimitsInput } {
  if (optionsOrRegistry === undefined) return { registry: createRegistry() };
  if (optionsOrRegistry instanceof Object && 'lookup' in optionsOrRegistry) {
    return { registry: optionsOrRegistry };
  }
  const options = optionsOrRegistry as EvaluateOptions;
  return {
    registry: options.registry ?? createRegistry(),
    limits: options.limits,
  };
}

/** Evaluate with the default v1 registry (or supplied registry/options). */
export function evaluate(
  node: ExprNode,
  ctx: EvalContextV1,
  optionsOrRegistry?: EvaluateOptions | Registry,
): unknown {
  const { registry, limits } = splitOptions(optionsOrRegistry);
  return runEval(node, ctx, registry, limits).value;
}

export function evaluateIn(
  node: ExprNode,
  ctx: EvalContextV1,
  registry: Registry,
  limits?: LimitsInput,
): unknown {
  return runEval(node, ctx, registry, limits).value;
}

export function evaluateTracked(
  node: ExprNode,
  ctx: EvalContextV1,
  optionsOrRegistry?: EvaluateOptions | Registry,
): { value: unknown; deps: Deps } {
  const { registry, limits } = splitOptions(optionsOrRegistry);
  const result = runEval(node, ctx, registry, limits);
  return { value: result.value, deps: result.deps };
}

export function evaluateTrackedIn(
  node: ExprNode,
  ctx: EvalContextV1,
  registry: Registry,
  limits?: LimitsInput,
): { value: unknown; deps: Deps } {
  const result = runEval(node, ctx, registry, limits);
  return { value: result.value, deps: result.deps };
}

export interface EvalReport {
  value: unknown;
  deps: Deps;
  fuelUsed: number;
  maxDepth: number;
}

export function evaluateReport(
  node: ExprNode,
  ctx: EvalContextV1,
  registry?: Registry,
  limits?: LimitsInput,
): EvalReport {
  const result = runEval(node, ctx, registry ?? createRegistry(), limits);
  return {
    value: result.value,
    deps: result.deps,
    fuelUsed: result.fuelUsed,
    maxDepth: result.maxDepth,
  };
}
