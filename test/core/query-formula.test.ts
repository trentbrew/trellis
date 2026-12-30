/**
 * Formula-core query engine operators (ADR 0072 slices 3–6):
 * computed projections, expression filters, deps, rollups, cache invalidation
 * and Datalog rule predicates over the shared formula core.
 */

import { describe, it, expect } from 'vitest';
import { EAVStore } from '../../src/core/store/eav-store.js';
import { QueryEngine } from '../../src/core/query/engine.js';
import { parseQuery, parseRule } from '../../src/core/query/parser.js';
import { DatalogRuntime } from '../../src/core/query/datalog.js';
import { literal, variable } from '../../src/core/query/types.js';
import type { Query } from '../../src/core/query/types.js';
import { FormulaCache, createFormulaCache } from '../../src/formula/index.js';

function seedStore(): EAVStore {
  const store = new EAVStore();
  store.addFacts([
    { e: 'proj:alpha', a: 'type', v: 'Project' },
    { e: 'proj:alpha', a: 'name', v: 'Alpha' },
    { e: 'proj:alpha', a: 'priority', v: 1 },
    { e: 'proj:alpha', a: 'budget', v: 100 },
    { e: 'proj:beta', a: 'type', v: 'Project' },
    { e: 'proj:beta', a: 'name', v: 'Beta' },
    { e: 'proj:beta', a: 'priority', v: 2 },
    { e: 'proj:beta', a: 'budget', v: 200 },
    { e: 'proj:gamma', a: 'type', v: 'Project' },
    { e: 'proj:gamma', a: 'name', v: 'Gamma' },
    { e: 'proj:gamma', a: 'priority', v: 3 },
    { e: 'proj:gamma', a: 'budget', v: 300 },
    { e: 'task:1', a: 'type', v: 'Task' },
    { e: 'task:1', a: 'title', v: 'One' },
    { e: 'task:1', a: 'projId', v: 'proj:alpha' },
    { e: 'task:2', a: 'type', v: 'Task' },
    { e: 'task:2', a: 'title', v: 'Two' },
    { e: 'task:2', a: 'projId', v: 'proj:beta' },
  ]);
  return store;
}

function baseQuery(overrides: Partial<Query> = {}): Query {
  return {
    select: ['e'],
    where: [
      { kind: 'fact', entity: variable('e'), attribute: literal('type'), value: literal('Project') },
      { kind: 'fact', entity: variable('e'), attribute: literal('name'), value: variable('name') },
      { kind: 'fact', entity: variable('e'), attribute: literal('priority'), value: variable('priority') },
      { kind: 'fact', entity: variable('e'), attribute: literal('budget'), value: variable('budget') },
    ],
    filters: [],
    aggregates: [],
    orderBy: [],
    limit: 0,
    offset: 0,
    ...overrides,
  };
}

describe('Formula core query operators (ADR 0072)', () => {
  it('evaluates expression filters through the formula parser', () => {
    const q = parseQuery(
      'SELECT ?name WHERE { [?e "type" "Project"] [?e "name" ?name] [?e "priority" ?priority] } FILTER $gt($priority, 1) ORDER BY ?name',
    );
    const result = new QueryEngine(seedStore()).execute(q);
    expect(result.bindings.map((b) => b.name)).toEqual(['Beta', 'Gamma']);
  });

  it('preserves legacy structured filter semantics, including missing variables', () => {
    const q = baseQuery({
      filters: [{ kind: 'filter', left: variable('name'), op: 'contains', right: literal('a') }],
    });
    const result = new QueryEngine(seedStore()).execute(q);
    expect(result.bindings.map((b) => b.e).sort()).toEqual(['proj:alpha', 'proj:beta', 'proj:gamma']);
    const missing = baseQuery({
      filters: [{ kind: 'filter', left: variable('nope'), op: '=', right: literal('x') }],
    });
    expect(new QueryEngine(seedStore()).execute(missing).count).toBe(0);
  });

  it('evaluates computed projections and reports tracked deps', () => {
    const q = baseQuery({
      select: ['name', 'scaled'],
      computed: [{ as: 'scaled', formula: '$mul($budget, 2)' }],
    });
    const result = new QueryEngine(seedStore()).execute(q, { request: { factor: 1 } });
    expect(result.bindings).toEqual([
      { name: 'Alpha', scaled: 200 },
      { name: 'Beta', scaled: 400 },
      { name: 'Gamma', scaled: 600 },
    ]);
    expect(result.deps).toContain('record.budget');
  });

  it('supports parsed COMPUTED clauses and expression filters together', () => {
    const q = parseQuery(
      'SELECT ?name ?score WHERE { [?e "type" "Project"] [?e "name" ?name] [?e "budget" ?budget] [?e "priority" ?priority] } COMPUTED ?score AS $add($budget, $priority) FILTER $gt($score, 102)',
    );
    const result = new QueryEngine(seedStore()).execute(q);
    expect(result.bindings).toEqual([
      { name: 'Beta', score: 202 },
      { name: 'Gamma', score: 303 },
    ]);
  });

  it('maps formula errors to null instead of throwing', () => {
    const q = baseQuery({
      select: ['name', 'bad'],
      computed: [{ as: 'bad', formula: '$unknown($budget)' }],
    });
    const result = new QueryEngine(seedStore()).execute(q);
    expect(result.bindings[0]).toEqual({ name: 'Alpha', bad: null });
  });

  it('aggregates formula expressions', () => {
    const q = baseQuery({
      select: ['avgScaled'],
      aggregates: [{ op: 'avg', variable: 'budget', as: 'avgScaled', formula: '$mul($budget, 2)' }],
    });
    const result = new QueryEngine(seedStore()).execute(q);
    expect(result.bindings[0]!.avgScaled).toBe(400);
  });

  it('evaluates rollup projections over the store', () => {
    const q = baseQuery({
      select: ['e', 'tasks'],
      rollups: [
        {
          as: 'tasks',
          entity: 'e',
          rollup: {
            relationProperty: 'projId',
            targetProperty: 'id',
            aggregation: 'count',
            joinEntity: { type: 'Task', foreignKey: 'projId' },
          },
        },
      ],
    });
    const result = new QueryEngine(seedStore()).execute(q);
    const counts = Object.fromEntries(result.bindings.map((b) => [b.e, b.tasks]));
    expect(counts).toEqual({ 'proj:alpha': 1, 'proj:beta': 1, 'proj:gamma': 0 });
  });

  it('evaluates Datalog rule predicates and computed bindings through the formula core', () => {
    const rule = parseRule(
      'big(?e, ?double) :- [?e "type" "Project"], [?e "budget" ?budget], COMPUTED ?double AS $mul($budget, 2), FILTER $gt($double, 250)',
    );
    expect(rule.computed).toEqual([
      { as: 'double', formula: '$mul($budget, 2)', dialect: 'kernel-fn' },
    ]);
    expect(rule.filters[0]).toMatchObject({ kind: 'expr', formula: '$gt($double, 250)' });
    const rt = new DatalogRuntime(seedStore());
    rt.addRule(rule);
    const r = rt.getEngine().execute({
      select: ['e', 'double'],
      where: [{ kind: 'rule', name: 'big', args: [variable('e'), variable('double')] }],
      filters: [],
      aggregates: [],
      orderBy: [],
      limit: 0,
      offset: 0,
    });
    expect(r.bindings).toEqual([
      { e: 'proj:beta', double: 400 },
      { e: 'proj:gamma', double: 600 },
    ]);
  });

  it('FormulaCache tracks dynamic links and invalidates by dep key', () => {
    const cache: FormulaCache = createFormulaCache();
    const ctx = {
      record: { linkId: 'n:1' },
      links: { 'n:1': { value: 10 } },
    };
    const first = cache.evaluateTracked('$get($linkId, "value")', 'kernel-fn', ctx);
    expect(first.value).toBe(10);
    expect(first.cached).toBe(false);
    expect(first.deps.keys()).toContain('link:n:1.value');

    const second = cache.evaluateTracked('$get($linkId, "value")', 'kernel-fn', ctx);
    expect(second.cached).toBe(true);

    const changed = cache.evaluateTracked('$get($linkId, "value")', 'kernel-fn', {
      record: { linkId: 'n:1' },
      links: { 'n:1': { value: 20 } },
    });
    expect(changed.value).toBe(20);

    const removed = cache.invalidate('link:n:1');
    expect(removed).toBeGreaterThan(0);
    expect(cache.size).toBe(0);
  });

  it('QueryEngine exposes dependency-key invalidation for its formula cache', () => {
    const engine = new QueryEngine(seedStore());
    const q = baseQuery({
      select: ['name', 'scaled'],
      computed: [{ as: 'scaled', formula: '$mul($budget, 2)' }],
    });
    engine.execute(q);
    expect(engine.cache.size).toBeGreaterThan(0);
    engine.invalidate('record.budget');
    expect(engine.cache.size).toBe(0);
  });
});
