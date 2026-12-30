import type { CmpOp, ExprNode } from './ir.js';
import { numberToString } from './value.js';

function cmpText(op: CmpOp): string {
  switch (op) {
    case '==':
      return '==';
    case '!=':
      return '!=';
    case '<':
      return '<';
    case '<=':
      return '<=';
    case '>':
      return '>';
    case '>=':
      return '>=';
  }
}

export function serialize(
  node: ExprNode,
  dialect: 'kernel-fn' | 'cms-brace' | 'pb-compat' = 'kernel-fn',
): string {
  switch (node.kind) {
    case 'number':
      return numberToString(node.value);
    case 'null':
      return 'null';
    case 'string':
      return `"${node.value}"`;
    case 'bool':
      return node.value ? 'true' : 'false';
    case 'field':
      if (dialect === 'kernel-fn') {
        return `$${node.path.join('.')}`;
      }
      if (node.scope === 'request') {
        return `@request.${node.path.join('.')}`;
      }
      if (dialect === 'cms-brace') {
        return `{${node.path[0] ?? ''}}`;
      }
      return `@${node.path.join('.')}`;
    case 'unary':
      return `(-${serialize(node.arg, dialect)})`;
    case 'binop':
      return `(${serialize(node.left, dialect)} ${node.op} ${serialize(node.right, dialect)})`;
    case 'cmp':
      return `(${serialize(node.left, dialect)} ${cmpText(node.op)} ${serialize(node.right, dialect)})`;
    case 'and':
      return `(${serialize(node.left, dialect)} && ${serialize(node.right, dialect)})`;
    case 'or':
      return `(${serialize(node.left, dialect)} || ${serialize(node.right, dialect)})`;
    case 'not':
      return `(!${serialize(node.arg, dialect)})`;
    case 'lambda':
      return `fn($${node.param}) => ${serialize(node.body, dialect)}`;
    case 'call': {
      const name =
        dialect === 'pb-compat' && node.name.startsWith('$')
          ? node.name.slice(1)
          : node.name;
      return `${name}(${node.args.map((a) => serialize(a, dialect)).join(', ')})`;
    }
    default: {
      const _exhaustive: never = node;
      return _exhaustive;
    }
  }
}
