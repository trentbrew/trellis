import type { CmpOp, DialectTag, ExprNode, Span } from './ir.js';
import { ParseError } from './errors.js';
import type { FuelState, Limits, LimitsInput } from './limits.js';
import { resolveLimits } from './limits.js';

export { ParseError } from './errors.js';

/** UTF-8 byte offset of a UTF-16 code-unit index (spans are byte offsets). */
export function byteOffset(src: string, index: number): number {
  let bytes = 0;
  for (let i = 0; i < index && i < src.length; i++) {
    const code = src.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < index) {
      const next = src.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function byteSpan(src: string, startChar: number, endChar: number): Span {
  return { start: byteOffset(src, startChar), end: byteOffset(src, endChar) };
}

function isDigit(c: string): boolean {
  return c >= '0' && c <= '9';
}

function isSpace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r';
}

function isIdentStart(c: string | undefined): boolean {
  if (c === undefined) return false;
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
}

function isIdent(c: string | undefined): boolean {
  if (c === undefined) return false;
  return isIdentStart(c) || isDigit(c);
}

function skipWs(s: string, i: number): number {
  let j = i;
  while (j < s.length && isSpace(s[j]!)) j++;
  return j;
}

function rtrimWs(s: string, end: number): number {
  let j = end;
  while (j > 0 && isSpace(s[j - 1]!)) j--;
  return j;
}

/**
 * pb-compat fence: `$` immediately followed by an identifier start outside
 * strings is forbidden (`PbKernelRefForbidden`). `$` inside a string is text.
 */
export function assertPbCompatSurface(expr: string): void {
  const src = String(expr);
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j++;
      if (j >= src.length) return;
      i = j + 1;
      continue;
    }
    if (c === '$' && i + 1 < src.length && isIdentStart(src[i + 1])) {
      throw new ParseError(
        'pb-compat: kernel $ refs not allowed',
        'PbKernelRefForbidden',
        byteSpan(src, i, i + 2),
      );
    }
    i += 1;
  }
}

// ─────────────────────────── kernel-fn parser ───────────────────────────

interface ParseState {
  src: string;
  dialect: DialectTag;
  limits: Limits;
  fuel: FuelState;
}

function fail(st: ParseState, kind: string, startChar: number, endChar: number): never {
  throw new ParseError(kind, kind, byteSpan(st.src, startChar, endChar));
}

function spendParse(st: ParseState, depth: number, atChar: number): void {
  const at = byteOffset(st.src, atChar);
  if (depth > st.limits.maxDepth) {
    throw new ParseError('DepthExceeded', 'DepthExceeded', { start: at, end: at });
  }
  if (st.fuel.fuel === 0) {
    throw new ParseError('FuelExhausted', 'FuelExhausted', { start: at, end: at });
  }
  st.fuel.fuel -= 1;
}

const NUMBER_LITERAL_RE = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|Infinity)$/;

function parseKernelAtom(
  st: ParseState,
  t: string,
  baseChar: number,
  depth: number,
): ExprNode {
  spendParse(st, depth, baseChar);
  const len = t.length;
  if (len === 0) fail(st, 'BadKernelExpr', baseChar, baseChar);
  const c0 = t[0]!;

  if (t.startsWith('fn(')) {
    const j = skipWs(t, 3);
    if (j >= len || t[j] !== '$') fail(st, 'BadKernelExpr', baseChar, baseChar + len);
    const ps = j + 1;
    if (ps >= len || !isIdentStart(t[ps])) fail(st, 'BadKernelExpr', baseChar, baseChar + len);
    let pe = ps + 1;
    while (pe < len && isIdent(t[pe])) pe++;
    const rp = skipWs(t, pe);
    if (rp >= len || t[rp] !== ')') fail(st, 'BadKernelExpr', baseChar, baseChar + len);
    const ar = skipWs(t, rp + 1);
    if (ar + 2 > len || t[ar] !== '=' || t[ar + 1] !== '>') {
      fail(st, 'BadKernelExpr', baseChar, baseChar + len);
    }
    const bs = skipWs(t, ar + 2);
    const be = rtrimWs(t, len);
    if (bs >= be) fail(st, 'BadKernelExpr', baseChar, baseChar + len);
    const param = t.slice(ps, pe);
    const body = parseKernelAtom(st, t.slice(bs, be), baseChar + bs, depth + 1);
    return { kind: 'lambda', param, body };
  }

  if (c0 === '$') {
    if (len < 2 || !isIdentStart(t[1])) fail(st, 'BadKernelExpr', baseChar, baseChar + len);
    let j = 2;
    while (j < len && isIdent(t[j])) j++;
    const path: string[] = [t.slice(1, j)];
    while (j < len && t[j] === '.') {
      const segS = j + 1;
      if (segS >= len || !isIdentStart(t[segS])) {
        fail(st, 'BadKernelExpr', baseChar, baseChar + len);
      }
      let segE = segS + 1;
      while (segE < len && isIdent(t[segE])) segE++;
      path.push(t.slice(segS, segE));
      j = segE;
    }
    if (j === len) {
      return { kind: 'field', path, scope: 'record' };
    }
    if (path.length === 1 && t[j] === '(' && t[len - 1] === ')') {
      const name = t.slice(0, j);
      const inner = t.slice(j + 1, len - 1);
      const args = splitKernelArgs(st, inner, baseChar + j + 1, depth + 1);
      return {
        kind: 'call',
        name,
        args,
        span: byteSpan(st.src, baseChar, baseChar + len),
      };
    }
    fail(st, 'BadKernelExpr', baseChar, baseChar + len);
  }

  if (t === 'true') return { kind: 'bool', value: true };
  if (t === 'false') return { kind: 'bool', value: false };
  if (t === 'null') return { kind: 'null' };

  if (len >= 2 && (c0 === '"' || c0 === "'") && t[len - 1] === c0) {
    return { kind: 'string', value: t.slice(1, len - 1) };
  }

  if (NUMBER_LITERAL_RE.test(t)) {
    const n = Number(t);
    if (!Number.isNaN(n)) return { kind: 'number', value: n };
  }
  fail(st, 'BadKernelExpr', baseChar, baseChar + len);
}

function pushKernelArg(
  out: ExprNode[],
  st: ParseState,
  raw: string,
  rawBaseChar: number,
  depth: number,
): void {
  const lead = skipWs(raw, 0);
  const end = rtrimWs(raw, raw.length);
  if (end > lead) {
    const atom = raw.slice(lead, end);
    out.push(parseKernelAtom(st, atom, rawBaseChar + lead, depth));
  }
}

function splitKernelArgs(
  st: ParseState,
  s: string,
  baseChar: number,
  depth: number,
): ExprNode[] {
  const out: ExprNode[] = [];
  let pdepth = 0;
  let start = 0;
  let quote = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (quote !== '') {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '(') {
      pdepth += 1;
    } else if (c === ')') {
      if (pdepth > 0) pdepth -= 1;
    } else if (c === ',' && pdepth === 0) {
      pushKernelArg(out, st, s.slice(start, i), baseChar + start, depth);
      start = i + 1;
    }
    i += 1;
  }
  pushKernelArg(out, st, s.slice(start), baseChar + start, depth);
  return out;
}

// ─────────────────────────── infix parser (Pratt) ───────────────────────────

type InfixOp =
  | { kind: 'add' }
  | { kind: 'sub' }
  | { kind: 'mul' }
  | { kind: 'div' }
  | { kind: 'cmp'; op: CmpOp }
  | { kind: 'and' }
  | { kind: 'or' };

function infixOpAt(
  src: string,
  k: number,
  dialect: DialectTag,
): { op: InfixOp; prec: number; width: number } | null {
  if (k >= src.length) return null;
  const c = src[k]!;
  const next = k + 1 < src.length ? src[k + 1]! : '';
  if (dialect === 'pb-compat') {
    if (c === '|' && next === '|') return { op: { kind: 'or' }, prec: 1, width: 2 };
    if (c === '&' && next === '&') return { op: { kind: 'and' }, prec: 2, width: 2 };
    if (c === '=' && next === '=') return { op: { kind: 'cmp', op: '==' }, prec: 3, width: 2 };
    if (c === '!' && next === '=') return { op: { kind: 'cmp', op: '!=' }, prec: 3, width: 2 };
    if (c === '<') {
      if (next === '=') return { op: { kind: 'cmp', op: '<=' }, prec: 3, width: 2 };
      return { op: { kind: 'cmp', op: '<' }, prec: 3, width: 1 };
    }
    if (c === '>') {
      if (next === '=') return { op: { kind: 'cmp', op: '>=' }, prec: 3, width: 2 };
      return { op: { kind: 'cmp', op: '>' }, prec: 3, width: 1 };
    }
    if (c === '+') return { op: { kind: 'add' }, prec: 4, width: 1 };
    if (c === '-') return { op: { kind: 'sub' }, prec: 4, width: 1 };
    if (c === '*') return { op: { kind: 'mul' }, prec: 5, width: 1 };
    if (c === '/') return { op: { kind: 'div' }, prec: 5, width: 1 };
    return null;
  }
  if (c === '+') return { op: { kind: 'add' }, prec: 1, width: 1 };
  if (c === '-') return { op: { kind: 'sub' }, prec: 1, width: 1 };
  if (c === '*') return { op: { kind: 'mul' }, prec: 2, width: 1 };
  if (c === '/') return { op: { kind: 'div' }, prec: 2, width: 1 };
  return null;
}

function combineInfix(op: InfixOp, left: ExprNode, right: ExprNode): ExprNode {
  switch (op.kind) {
    case 'add':
      return { kind: 'binop', op: '+', left, right };
    case 'sub':
      return { kind: 'binop', op: '-', left, right };
    case 'mul':
      return { kind: 'binop', op: '*', left, right };
    case 'div':
      return { kind: 'binop', op: '/', left, right };
    case 'cmp':
      return { kind: 'cmp', op: op.op, left, right };
    case 'and':
      return { kind: 'and', left, right };
    case 'or':
      return { kind: 'or', left, right };
  }
}

function parseCallArgs(
  st: ParseState,
  i: number,
  depth: number,
): { args: ExprNode[]; after: number } {
  const src = st.src;
  const args: ExprNode[] = [];
  const pos0 = skipWs(src, i);
  if (pos0 < src.length && src[pos0] === ')') {
    return { args, after: pos0 + 1 };
  }
  let pos = pos0;
  for (;;) {
    const { node: arg, after } = parseInfix(st, pos, 0, depth + 1);
    args.push(arg);
    const m = skipWs(src, after);
    if (m >= src.length) fail(st, 'ExpectedParen', m, m);
    const c = src[m]!;
    if (c === ',') {
      pos = m + 1;
    } else if (c === ')') {
      return { args, after: m + 1 };
    } else {
      fail(st, 'ExpectedParen', m, m + 1);
    }
  }
}

function parsePrimary(
  st: ParseState,
  i: number,
  depth: number,
): { node: ExprNode; after: number } {
  const src = st.src;
  const k = skipWs(src, i);
  spendParse(st, depth, k);
  if (k >= src.length) fail(st, 'BadPrimary', k, k);
  const c = src[k]!;

  if (c === '(') {
    const inner = parseInfix(st, k + 1, 0, depth + 1);
    const m = skipWs(src, inner.after);
    if (m >= src.length || src[m] !== ')') fail(st, 'ExpectedParen', m, m);
    return { node: inner.node, after: m + 1 };
  }

  if (c === '-') {
    const arg = parsePrimary(st, k + 1, depth + 1);
    return { node: { kind: 'unary', op: '-', arg: arg.node }, after: arg.after };
  }

  if (st.dialect === 'pb-compat' && c === '!') {
    const arg = parsePrimary(st, k + 1, depth + 1);
    return { node: { kind: 'not', arg: arg.node }, after: arg.after };
  }

  if (st.dialect === 'pb-compat' && (c === '"' || c === "'")) {
    const quote = c;
    let j = k + 1;
    while (j < src.length && src[j] !== quote) j++;
    if (j >= src.length) fail(st, 'UnterminatedString', k, src.length);
    return { node: { kind: 'string', value: src.slice(k + 1, j) }, after: j + 1 };
  }

  if (st.dialect === 'pb-compat' && isIdentStart(c)) {
    let j = k + 1;
    while (j < src.length && isIdent(src[j])) j++;
    const word = src.slice(k, j);
    if (word === 'true') return { node: { kind: 'bool', value: true }, after: j };
    if (word === 'false') return { node: { kind: 'bool', value: false }, after: j };
    if (word === 'null') return { node: { kind: 'null' }, after: j };
    const m = skipWs(src, j);
    if (m < src.length && src[m] === '(') {
      const { args, after } = parseCallArgs(st, m + 1, depth + 1);
      return {
        node: {
          kind: 'call',
          name: '$' + word,
          args,
          span: byteSpan(src, k, after),
        },
        after,
      };
    }
    fail(st, 'BadPrimary', k, j);
  }

  if (isDigit(c)) {
    let j = k;
    while (j < src.length && isDigit(src[j]!)) j++;
    if (j < src.length && src[j] === '.' && j + 1 < src.length && isDigit(src[j + 1]!)) {
      j += 2;
      while (j < src.length && isDigit(src[j]!)) j++;
    }
    const n = Number(src.slice(k, j));
    if (Number.isNaN(n)) fail(st, 'BadPrimary', k, j);
    return { node: { kind: 'number', value: n }, after: j };
  }

  if (st.dialect === 'cms-brace' && c === '{') {
    const end = src.indexOf('}', k + 1);
    if (end < 0) fail(st, 'UnclosedBrace', k, k + 1);
    const name = src.slice(k + 1, end).trim();
    if (name.length === 0) fail(st, 'EmptyField', k, end + 1);
    return {
      node: { kind: 'field', path: [name], scope: 'record' },
      after: end + 1,
    };
  }

  if (st.dialect === 'pb-compat' && c === '@') {
    let j = k + 1;
    if (j >= src.length || !isIdentStart(src[j])) fail(st, 'BadRef', k, j);
    j += 1;
    while (j < src.length && (isIdent(src[j]) || src[j] === '.')) j++;
    const raw = src.slice(k + 1, j);
    if (raw.startsWith('request.')) {
      return {
        node: { kind: 'field', path: raw.slice(8).split('.'), scope: 'request' },
        after: j,
      };
    }
    return {
      node: { kind: 'field', path: raw.split('.'), scope: 'record' },
      after: j,
    };
  }

  fail(st, 'BadPrimary', k, k + 1);
}

function parseInfix(
  st: ParseState,
  i: number,
  minPrec: number,
  depth: number,
): { node: ExprNode; after: number } {
  const src = st.src;
  const primary = parsePrimary(st, i, depth);
  let node = primary.node;
  let pos = primary.after;
  for (;;) {
    const k = skipWs(src, pos);
    if (k >= src.length) return { node, after: pos };
    const found = infixOpAt(src, k, st.dialect);
    if (!found) return { node, after: pos };
    if (found.prec < minPrec) return { node, after: pos };
    const rhs = parseInfix(st, k + found.width, found.prec + 1, depth + 1);
    node = combineInfix(found.op, node, rhs.node);
    pos = rhs.after;
  }
}

// ─────────────────────────── public parse ───────────────────────────

export function parseWith(expr: string, dialect: DialectTag, limitsInput?: LimitsInput): ExprNode {
  const src = String(expr);
  const limits = resolveLimits(limitsInput);
  const st: ParseState = { src, dialect, limits, fuel: { fuel: limits.fuel } };

  if (dialect === 'kernel-fn') {
    const start = skipWs(src, 0);
    const end = rtrimWs(src, src.length);
    const t = end > start ? src.slice(start, end) : '';
    return parseKernelAtom(st, t, start, 0);
  }

  if (dialect === 'pb-compat') assertPbCompatSurface(src);
  const parsed = parseInfix(st, 0, 0, 0);
  const end = skipWs(src, parsed.after);
  if (end < src.length) fail(st, 'TrailingTokens', end, src.length);
  return parsed.node;
}

export function parse(expr: string, dialect: DialectTag): ExprNode {
  return parseWith(expr, dialect);
}

/** Debug helper retained from the original TS API (not a semantics surface). */
export function tokenize(expr: string, dialect: DialectTag): string[] {
  if (dialect === 'kernel-fn') {
    return expr
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  }
  const lex: string[] = [];
  const src = String(expr);
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (isSpace(c)) {
      i++;
      continue;
    }
    if ('()+-*/!<>=&|,'.includes(c) || (dialect === 'pb-compat' && c === '@') || (dialect === 'cms-brace' && c === '{')) {
      lex.push(c);
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j++;
      lex.push(src.slice(i, Math.min(j + 1, src.length)));
      i = Math.min(j + 1, src.length);
      continue;
    }
    if (isDigit(c)) {
      let j = i;
      while (j < src.length && (isDigit(src[j]!) || src[j] === '.')) j++;
      lex.push(src.slice(i, j));
      i = j;
      continue;
    }
    let j = i;
    while (j < src.length && /[A-Za-z0-9_.$]/.test(src[j]!)) j++;
    if (j === i) j++;
    lex.push(src.slice(i, j));
    i = j;
  }
  return lex;
}
