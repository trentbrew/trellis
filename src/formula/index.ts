import type { DialectTag, ExprNode } from './ir.js';
import type { EvalContextV1 } from './context.js';
import { parse, parseWith, tokenize as tokenizeExpr, ParseError } from './parse.js';
import { serialize as serializeNode } from './serialize.js';
import {
  evaluate,
  evaluateIn,
  evaluateTracked,
  evaluateTrackedIn,
  evaluateReport,
} from './evaluate.js';
import type { EvalReport, EvaluateOptions } from './evaluate.js';

export type { DialectTag, ExprNode, EvalContextV1, EvalReport, EvaluateOptions };
export type { Scope, BinOp, CmpOp, Span } from './ir.js';
export {
  FormulaCache,
  createFormulaCache,
  stableValueKey,
} from './cache.js';
export type {
  FormulaCacheOptions,
  FormulaCacheEvaluateOptions,
  CachedFormulaResult,
} from './cache.js';
export type { AstInfo, FieldRef } from './inspect.js';
export type { Limits, LimitsInput } from './limits.js';
export { ParseError, FormulaError, FormulaErr, isFormulaErr } from './errors.js';
export { V1_BUILTIN_NAMES, createRegistry, registerLists, Registry } from './registry.js';
export type { Builtin, BuiltinFn } from './registry.js';
export { Deps, resolveDep, depKey } from './context.js';
export { inspect } from './inspect.js';
export {
  numberToString,
  valueToString,
  toNumber,
  truthy,
  strictEq,
} from './value.js';
export { parse, parseWith, tokenizeExpr as tokenize, serializeNode as serialize };
export {
  evaluate,
  evaluateIn,
  evaluateTracked,
  evaluateTrackedIn,
  evaluateReport,
};
export const evaluateNode = evaluate;

export function parseAndEvaluate(
  expr: string,
  dialect: DialectTag,
  context: EvalContextV1,
): unknown {
  const ast = parse(expr, dialect);
  return evaluate(ast, context);
}

export function roundtripCanonical(expr: string, dialect: DialectTag): string {
  const ast = parse(expr, dialect);
  return serializeNode(ast, dialect);
}
