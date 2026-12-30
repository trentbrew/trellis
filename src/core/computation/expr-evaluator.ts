/**
 * Expression Evaluator — compatibility shim over the formula core.
 *
 * The kernel formula language (`$field`, `$fn(...)`, ...) is now parsed and
 * evaluated by `src/formula` (ADR 0072). `ExprEvaluator` / `evalExpr` remain
 * exported for existing callers, but they no longer implement a second
 * expression language or coercion rules.
 */

import type { Atom } from '../store/eav-store.js';
import {
  ParseError,
  evaluateIn,
  parseWith,
  type DialectTag,
  type Registry,
} from '../../formula/index.js';
import {
  createKernelRegistry,
  formulaValueToAtom,
  getKernelRegistry,
} from './formula-runtime.js';

export interface EvalContext {
  [key: string]: unknown;
}

const kernelRegistry: Registry = getKernelRegistry();

export class ExprEvaluator {
  private readonly registry: Registry;
  private readonly dialect: DialectTag;

  constructor(options: { registry?: Registry; dialect?: DialectTag } = {}) {
    this.registry = options.registry ?? kernelRegistry ?? createKernelRegistry();
    this.dialect = options.dialect ?? 'kernel-fn';
  }

  /**
   * Evaluate an expression string against a context using the formula core.
   */
  eval(expr: string, context: EvalContext): unknown {
    const trimmed = expr.trim();
    try {
      const ast = parseWith(trimmed, this.dialect);
      return evaluateIn(ast, { record: context as Record<string, unknown> }, this.registry);
    } catch (error) {
      // Legacy surface fell back to the trimmed literal for bare identifiers.
      if (error instanceof ParseError) return trimmed;
      throw error;
    }
  }
}

/**
 * Evaluate an expression and return a valid Atom (legacy boundary mapping).
 */
export function evalExpr(expr: string, context: EvalContext): Atom {
  return formulaValueToAtom(new ExprEvaluator().eval(expr, context));
}
