import type { ExprNode, Scope } from './ir.js';
import { depKey } from './context.js';

export interface FieldRef {
  scope: Scope;
  /** Dotted path without the scope prefix (e.g. "customer.tier"). */
  path: string;
  /** Qualified dependency key (e.g. "record.customer.tier"). */
  key: string;
}

export interface AstInfo {
  /** Deduplicated field references (lambda-local fields excluded). */
  fields: FieldRef[];
  /** Deduplicated call names, including leading `$` where present. */
  calls: string[];
}

function collectLambdaParams(node: ExprNode, params: Set<string>): void {
  switch (node.kind) {
    case 'lambda':
      params.add(node.param);
      collectLambdaParams(node.body, params);
      return;
    case 'unary':
    case 'not':
      collectLambdaParams(node.arg, params);
      return;
    case 'binop':
    case 'cmp':
    case 'and':
    case 'or':
      collectLambdaParams(node.left, params);
      collectLambdaParams(node.right, params);
      return;
    case 'call':
      for (const arg of node.args) collectLambdaParams(arg, params);
      return;
    default:
      return;
  }
}

function walkInfo(
  node: ExprNode,
  params: ReadonlySet<string>,
  seenFields: Set<string>,
  fields: FieldRef[],
  seenCalls: Set<string>,
  calls: string[],
): void {
  switch (node.kind) {
    case 'field': {
      const first = node.path[0] ?? '';
      if (params.has(first)) return;
      const key = depKey(node.scope, node.path);
      if (seenFields.has(key)) return;
      seenFields.add(key);
      fields.push({ scope: node.scope, path: node.path.join('.'), key });
      return;
    }
    case 'call':
      if (!seenCalls.has(node.name)) {
        seenCalls.add(node.name);
        calls.push(node.name);
      }
      for (const arg of node.args) {
        walkInfo(arg, params, seenFields, fields, seenCalls, calls);
      }
      return;
    case 'unary':
    case 'not':
      walkInfo(node.arg, params, seenFields, fields, seenCalls, calls);
      return;
    case 'binop':
    case 'cmp':
    case 'and':
    case 'or':
      walkInfo(node.left, params, seenFields, fields, seenCalls, calls);
      walkInfo(node.right, params, seenFields, fields, seenCalls, calls);
      return;
    case 'lambda':
      walkInfo(node.body, params, seenFields, fields, seenCalls, calls);
      return;
    default:
      return;
  }
}

/** Static AST walk: referenced fields (lambda-locals excluded) and called functions. */
export function inspect(node: ExprNode): AstInfo {
  const params = new Set<string>();
  collectLambdaParams(node, params);
  const fields: FieldRef[] = [];
  const calls: string[] = [];
  walkInfo(node, params, new Set(), fields, new Set(), calls);
  return { fields, calls };
}
