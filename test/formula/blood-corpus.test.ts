import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  createRegistry,
  evaluate,
  evaluateIn,
  evaluateReport,
  evaluateTrackedIn,
  FormulaError,
  FormulaErr,
  inspect,
  isFormulaErr,
  parse,
  parseWith,
  registerLists,
  serialize,
  toNumber,
  type DialectTag,
  type EvalContextV1,
  type LimitsInput,
  type Registry,
} from '../../src/formula/index.js';
import { ParseError } from '../../src/formula/parse.js';
import { classifyPbCompat } from '../../src/formula/adapters/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const corpusPath = join(here, 'blood-corpus.jsonl');

type CorpusOp =
  | 'eval'
  | 'parseError'
  | 'serialize'
  | 'tracked'
  | 'inspect'
  | 'report'
  | 'classify'
  | 'evalThrows';

interface SpanSpec {
  start: number;
  end: number;
}

interface ErrSpec {
  kind: string;
  name?: string;
  span?: SpanSpec;
}

interface CorpusRow {
  id: string;
  op?: CorpusOp;
  dialect?: DialectTag;
  expr: string;
  context?: EvalContextV1;
  registry?: 'lists';
  limits?: { max_depth?: number; maxDepth?: number; fuel?: number };
  expected?: unknown;
  expectErr?: ErrSpec;
  expectParseError?: ErrSpec;
  expectThrows?: string;
  expectedDeps?: string[];
  expectedClass?: string;
  expectedFields?: string[];
  expectedCalls?: string[];
  expectedFuelUsed?: number;
  expectedMaxDepth?: number;
}

function loadCorpus(): CorpusRow[] {
  return readFileSync(corpusPath, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CorpusRow);
}

const rows = loadCorpus();

function buildRegistry(name?: string): Registry {
  const registry = createRegistry();
  if (name === 'lists') registerLists(registry);
  return registry;
}

function contextOf(row: CorpusRow): EvalContextV1 {
  return row.context ?? { record: {} };
}

function limitsOf(row: CorpusRow): LimitsInput | undefined {
  return row.limits as LimitsInput | undefined;
}

function expectFormulaErr(value: unknown, spec: ErrSpec): void {
  expect(isFormulaErr(value)).toBe(true);
  const err = value as FormulaErr;
  expect(err.kind).toBe(spec.kind);
  if (spec.name !== undefined) expect(err.name).toBe(spec.name);
  if (spec.span !== undefined) {
    expect({ start: err.span.start, end: err.span.end }).toEqual(spec.span);
  }
}

function captureParseError(row: CorpusRow): ParseError {
  try {
    parseWith(row.expr, row.dialect!, limitsOf(row));
  } catch (error) {
    expect(error).toBeInstanceOf(ParseError);
    return error as ParseError;
  }
  throw new Error(`expected ParseError for ${row.id}`);
}

function captureThrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('blood formula corpus (turtlehq/formula v0.1.0)', () => {
  test('corpus has coverage across every semantics family', () => {
    expect(rows.length).toBeGreaterThanOrEqual(80);
    const ids = new Set(rows.map((r) => r.id));
    expect(ids.size).toBe(rows.length);
    expect(rows.some((r) => r.expectErr)).toBe(true);
    expect(rows.some((r) => r.expectParseError)).toBe(true);
    expect(rows.some((r) => r.op === 'tracked')).toBe(true);
    expect(rows.some((r) => r.op === 'serialize')).toBe(true);
    expect(rows.some((r) => r.op === 'inspect')).toBe(true);
    expect(rows.some((r) => r.registry === 'lists')).toBe(true);
  });

  for (const row of rows) {
    const op = row.op ?? 'eval';
    test(row.id, () => {
      const ctx = contextOf(row);
      if (row.expectParseError) {
        const error = captureParseError(row);
        expect(error.kind).toBe(row.expectParseError.kind);
        if (row.expectParseError.span) {
          expect({ start: error.span.start, end: error.span.end }).toEqual(
            row.expectParseError.span,
          );
        }
        return;
      }
      switch (op) {
        case 'eval': {
          const ast = parse(row.expr, row.dialect!);
          const value = evaluateIn(ast, ctx, buildRegistry(row.registry), limitsOf(row));
          if (row.expectErr) {
            expectFormulaErr(value, row.expectErr);
          } else {
            expect(value).toEqual(row.expected);
          }
          return;
        }
        case 'parseError': {
          const error = captureParseError(row);
          expect(error.kind).toBe(row.expectParseError!.kind);
          if (row.expectParseError!.span) {
            expect({ start: error.span.start, end: error.span.end }).toEqual(
              row.expectParseError!.span,
            );
          }
          return;
        }
        case 'serialize': {
          const ast = parse(row.expr, row.dialect!);
          const text = serialize(ast, row.dialect!);
          expect(text).toBe(row.expected);
          const reparsed = parse(text, row.dialect!);
          expect(serialize(reparsed, row.dialect!)).toBe(text);
          return;
        }
        case 'tracked': {
          const ast = parse(row.expr, row.dialect!);
          const { value, deps } = evaluateTrackedIn(
            ast,
            ctx,
            buildRegistry(row.registry),
            limitsOf(row),
          );
          expect(value).toEqual(row.expected);
          const actual = deps.keys().sort();
          const expected = [...(row.expectedDeps ?? [])].sort();
          expect(actual).toEqual(expected);
          expect(deps.len).toBe(expected.length);
          return;
        }
        case 'inspect': {
          const info = inspect(parse(row.expr, row.dialect!));
          expect(info.fields.map((f) => f.key)).toEqual(row.expectedFields);
          expect(info.calls).toEqual(row.expectedCalls);
          return;
        }
        case 'report': {
          const report = evaluateReport(
            parse(row.expr, row.dialect!),
            ctx,
            buildRegistry(row.registry),
            limitsOf(row),
          );
          expect(report.value).toEqual(row.expected);
          expect(report.fuelUsed).toBe(row.expectedFuelUsed);
          expect(report.maxDepth).toBe(row.expectedMaxDepth);
          expect(report.deps.len).toBe(0);
          return;
        }
        case 'classify': {
          expect(classifyPbCompat(row.expr)).toBe(row.expectedClass);
          return;
        }
        case 'evalThrows': {
          const ast = parse(row.expr, row.dialect!);
          const error = captureThrown(() =>
            evaluateIn(ast, ctx, buildRegistry(row.registry), limitsOf(row)),
          );
          expect(error).toBeInstanceOf(FormulaError);
          expect((error as FormulaError).kind).toBe(row.expectThrows);
          return;
        }
      }
    });
  }

  test('registry: host overlay adds and never shadows v1', () => {
    const ctx: EvalContextV1 = { record: { price: [12.5] } };
    const reg = createRegistry();
    const hostVat = (args: unknown[]) => toNumber(args[0]) * 0.2;
    expect(reg.register('$add', hostVat)).toBe(false);
    expect(reg.register('$vat', hostVat)).toBe(true);
    expect(reg.register('$vat', hostVat)).toBe(false);
    expect(reg.has('$vat')).toBe(true);
    expect(reg.has('$add')).toBe(true);
    expect(reg.has('$nope')).toBe(false);

    const ast = parse('$vat($price)', 'kernel-fn');
    expect(evaluateIn(ast, ctx, reg)).toBe(2.5);
    const plain = evaluate(ast, ctx);
    expect(isFormulaErr(plain)).toBe(true);
    expect((plain as FormulaErr).kind).toBe('UnknownFunction');
    expect((plain as FormulaErr).name).toBe('$vat');
  });

  test('builtin cost is charged from fuel', () => {
    const reg = createRegistry();
    expect(reg.register_cost('$slow', () => 1, 5)).toBe(true);
    const ast = parse('$slow(1)', 'kernel-fn');
    const ctx: EvalContextV1 = { record: {} };
    expect(
      evaluateIn(ast, ctx, reg, { max_depth: 64, fuel: 10 }),
    ).toBe(1);
    const error = captureThrown(() =>
      evaluateIn(ast, ctx, reg, { max_depth: 64, fuel: 4 }),
    );
    expect(error).toBeInstanceOf(FormulaError);
    expect((error as FormulaError).kind).toBe('FuelExhausted');
  });

  test('list helpers are opt-in, not in the default registry', () => {
    const ast = parse('$sum($tags)', 'kernel-fn');
    const ctx: EvalContextV1 = { record: { tags: [1, 2] } };
    const plain = evaluate(ast, ctx);
    expect(isFormulaErr(plain)).toBe(true);
    expect((plain as FormulaErr).kind).toBe('UnknownFunction');
    expect((plain as FormulaErr).name).toBe('$sum');

    const reg = registerLists();
    expect(evaluateIn(ast, ctx, reg)).toBe(3);
    expect(reg.has('$sum')).toBe(true);
    expect(reg.register('$sum', () => 99)).toBe(false);
  });
});
