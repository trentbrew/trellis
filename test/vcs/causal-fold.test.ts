import { describe, expect, it } from 'vitest';
import {
  CausalIndex,
  DELETE_ATTRIBUTE,
  causalOpsFromJournal,
  type CausalFact,
  type CausalOp,
} from '../../src/vcs/causal-fold.js';
import type { VcsOp } from '../../src/vcs/types.js';

// A small journal builder: each op names its parent and its wall clock.
function op(hash: string, parent: string | null, time: number, facts: CausalFact[]): CausalOp {
  return { hash, parents: parent ? [parent] : [], time, agentId: 'agent:test', facts };
}
const set = (e: string, a: string, v: string): CausalFact => ({ e, a, v, assert: true });
const unset = (e: string, a: string, v: string): CausalFact => ({ e, a, v, assert: false });

const E = 'issue:T-1';

describe('causal fold (ADR 0071)', () => {
  it('a fork that writes two values keeps the newer and shows the other', () => {
    const ops = [
      op('h0', null, 1, [set(E, 'status', 'backlog')]),
      op('h1', 'h0', 10, [unset(E, 'status', 'backlog'), set(E, 'status', 'queue')]),
      op('h2', 'h0', 20, [unset(E, 'status', 'backlog'), set(E, 'status', 'in_progress')]),
    ];
    const r = new CausalIndex(ops).fold().slot(E, 'status')!;
    expect(r.value).toBe('in_progress');
    expect(r.losers.map((l) => [l.value, l.op])).toEqual([['queue', 'h1']]);
  });

  it('the newer write wins even when it sits earlier in the file', () => {
    const ops = [
      op('h0', null, 1, [set(E, 'status', 'backlog')]),
      op('h1', 'h0', 20, [set(E, 'status', 'in_progress')]),
      op('h2', 'h0', 10, [set(E, 'status', 'queue')]),
    ];
    expect(new CausalIndex(ops).fold().slot(E, 'status')!.value).toBe('in_progress');
  });

  it('a write that observed the other is not a conflict', () => {
    const ops = [
      op('h0', null, 1, [set(E, 'status', 'backlog')]),
      op('h1', 'h0', 10, [set(E, 'status', 'queue')]),
      op('h2', 'h1', 20, [set(E, 'status', 'in_progress')]),
    ];
    const r = new CausalIndex(ops).fold().slot(E, 'status')!;
    expect(r.value).toBe('in_progress');
    expect(r.losers).toEqual([]);
  });

  it('concurrent identical writes are not a conflict', () => {
    const ops = [
      op('h0', null, 1, []),
      op('h1', 'h0', 10, [set(E, 'type', 'Issue')]),
      op('h2', 'h0', 20, [set(E, 'type', 'Issue')]),
    ];
    expect(new CausalIndex(ops).fold().slot(E, 'type')!.losers).toEqual([]);
  });

  it('a delete beside a rename is not a conflict: both drop the old value', () => {
    const ops = [
      op('h0', null, 1, [set(E, 'title', 'a')]),
      op('h1', 'h0', 10, [unset(E, 'title', 'a')]),
      op('h2', 'h0', 20, [unset(E, 'title', 'a'), set(E, 'title', 'b')]),
    ];
    const r = new CausalIndex(ops).fold().slot(E, 'title')!;
    expect(r.value).toBe('b');
    expect(r.losers).toEqual([]);
  });

  it('a delete racing a re-add of the same value is a conflict the later stamp wins', () => {
    const ops = [
      op('h0', null, 1, [set(E, 'assignee', 'x')]),
      op('h1', 'h0', 10, [set(E, 'assignee', 'x')]),
      op('h2', 'h0', 20, [unset(E, 'assignee', 'x')]),
    ];
    const r = new CausalIndex(ops).fold().slot(E, 'assignee')!;
    expect(r.value).toBeUndefined();
    expect(r.losers.map((l) => [l.value, l.assert])).toEqual([['x', true]]);
  });

  it('a slow clock is bumped past its parent', () => {
    const ops = [
      op('h0', null, 100, [set(E, 'status', 'queue')]),
      op('h1', 'h0', 5, [set(E, 'status', 'closed')]),
    ];
    const index = new CausalIndex(ops);
    expect(index.clock).toEqual([100, 101]);
    expect(index.bumped).toBe(1);
    expect(index.fold().slot(E, 'status')!.value).toBe('closed');
  });

  it('a multi-valued attribute keeps every value and reports no losers', () => {
    const ops = [
      op('h0', null, 1, []),
      op('h1', 'h0', 10, [set(E, 'tags', 'a')]),
      op('h2', 'h0', 20, [set(E, 'tags', 'b')]),
    ];
    const state = new CausalIndex(ops).fold();
    expect(state.conflicts()).toEqual([]);
    expect(state.slot(E, 'tags')!.value).toBeDefined();
  });

  it('labels is one, as stored: conflicting label edits are a conflict', () => {
    const ops = [
      op('h0', null, 1, []),
      op('h1', 'h0', 10, [set(E, 'labels', 'a')]),
      op('h2', 'h0', 20, [set(E, 'labels', 'b')]),
    ];
    const r = new CausalIndex(ops).fold().slot(E, 'labels')!;
    expect(r.value).toBe('b');
    expect(r.losers.map((l) => [l.value, l.op])).toEqual([['a', 'h1']]);
  });

  it('v2 parents[] merge the heads they name', () => {
    const ops: CausalOp[] = [
      op('h0', null, 1, [set(E, 'status', 'backlog')]),
      op('h1', 'h0', 10, [set(E, 'status', 'queue')]),
      op('h2', 'h0', 20, [set(E, 'status', 'in_progress')]),
      { hash: 'h3', parents: ['h1', 'h2'], time: 30, facts: [set(E, 'status', 'closed')] },
    ];
    const index = new CausalIndex(ops);
    expect(index.forkPoints).toBe(1);
    expect(index.heads).toBe(1);
    const r = index.fold().slot(E, 'status')!;
    expect(r.value).toBe('closed');
    expect(r.losers).toEqual([]);
  });

  it('the fold is restricted to the entities asked for', () => {
    const ops = [op('h0', null, 1, [set(E, 'status', 'queue'), set('issue:T-2', 'status', 'queue')])];
    const state = new CausalIndex(ops).fold({ entity: (e) => e === E });
    expect(state.slot('issue:T-2', 'status')).toBeUndefined();
    expect(state.entity(E).map((r) => r.a)).toEqual(['status']);
  });

  it('reads journal ops through decompose, chained by previousHash', () => {
    const base = { agentId: 'agent:test', kind: 'vcs:issueUpdate' } as const;
    const journal = [
      { ...base, hash: 'j0', timestamp: '2026-01-01T00:00:00.000Z', vcs: { issueId: 'T-1', issueStatus: 'queue' } },
      { ...base, hash: 'j1', previousHash: 'j0', timestamp: '2026-01-01T00:00:01.000Z', vcs: { issueId: 'T-1' } },
    ] as unknown as VcsOp[];
    const ops = causalOpsFromJournal(journal);
    expect(ops.map((o) => o.parents)).toEqual([[], ['j0']]);
    expect(ops[1].time - ops[0].time).toBe(1000);
  });

  it('an entity tombstone hides attributes the delete never names', () => {
    const del: CausalFact = { e: 'file:a', a: DELETE_ATTRIBUTE, v: '', assert: false };
    const ops = [
      op('h0', null, 1, [set('file:a', 'type', 'FileNode'), set('file:a', 'size', '10')]),
      op('h1', 'h0', 2, [del, unset('file:a', 'type', 'FileNode')]),
    ];
    const state = new CausalIndex(ops).fold();
    expect(state.slot('file:a', 'size')!.value).toBeUndefined();
    expect(state.tombstoned()).toEqual(['file:a']);
  });

  it('a write after the tombstone re-creates the entity', () => {
    const del: CausalFact = { e: 'file:a', a: DELETE_ATTRIBUTE, v: '', assert: false };
    const ops = [
      op('h0', null, 1, [set('file:a', 'size', '10')]),
      op('h1', 'h0', 2, [del]),
      op('h2', 'h1', 3, [set('file:a', 'size', '12')]),
    ];
    const state = new CausalIndex(ops).fold();
    expect(state.slot('file:a', 'size')!.value).toBe('12');
    expect(state.tombstoned()).toEqual([]);
  });
});
