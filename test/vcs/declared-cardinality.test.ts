/** Declared attribute cardinality: one table decides what replaces what (ADR 0071). */
import { describe, expect, test } from 'vitest';
import { EAVStore } from '../../src/core/store/eav-store.js';
import {
  ATTRIBUTE_CARDINALITY,
  cardinalityOf,
  grantAttribute,
  isOneAttribute,
} from '../../src/vcs/attributes.js';
import {
  applyDecomposed,
  decompose,
  type KernelFact,
} from '../../src/vcs/decompose.js';
import type { VcsOp } from '../../src/vcs/types.js';

function makeOp(kind: string, vcs: Record<string, any>): VcsOp {
  return {
    hash: 'trellis:op:test',
    kind,
    timestamp: '2026-03-29T00:00:00.000Z',
    agentId: 'agent:test',
    vcs,
  };
}

function apply(store: EAVStore, kind: string, vcs: Record<string, any>): void {
  applyDecomposed(store, decompose(makeOp(kind, vcs)));
}

const values = (store: EAVStore, e: string, a: string) =>
  store.getFactsByEntity(e).filter((f) => f.a === a).map((f) => f.v);

describe('declared cardinality table', () => {
  test('labels is one, tags is many, grants are one by prefix', () => {
    expect(ATTRIBUTE_CARDINALITY.labels).toBe('one');
    expect(isOneAttribute('labels')).toBe(true);
    expect(cardinalityOf('tags')).toBe('many');
    expect(isOneAttribute(grantAttribute('identity:did:key:abc'))).toBe(true);
    // Generic attributes not in the table default to one, as the replay does.
    expect(cardinalityOf('some-user-attribute')).toBe('one');
  });

  test('an undeclared kernel attribute does not compile', () => {
    // @ts-expect-error -- 'notADeclaredAttribute' is not in attributes.ts
    const bad: KernelFact = { e: 'x', a: 'notADeclaredAttribute', v: 1 };
    expect(bad.a).toBe('notADeclaredAttribute');
  });
});

describe('decompose applies the table', () => {
  test('setting a status clears the old value without naming it', () => {
    const result = decompose(
      makeOp('vcs:issueUpdate', {
        issueId: 'TRL-1',
        oldIssueStatus: 'backlog',
        issueStatus: 'queue',
      }),
    );
    expect(result.deleteFacts).toHaveLength(0);
    expect(result.clearAttributes).toContainEqual({
      e: 'issue:TRL-1',
      a: 'status',
    });
    expect(result.addFacts).toContainEqual({
      e: 'issue:TRL-1',
      a: 'status',
      v: 'queue',
    });
  });

  test('a single op keeps only its last value for a one attribute', () => {
    const result = decompose(
      makeOp('vcs:issueCreate', {
        issueId: 'TRL-2',
        issueTitle: 'only title',
      }),
    );
    const titles = result.addFacts.filter(
      (f) => f.e === 'issue:TRL-2' && f.a === 'title',
    );
    expect(titles).toHaveLength(1);
    expect(result.clearAttributes).toContainEqual({
      e: 'issue:TRL-2',
      a: 'title',
    });
  });

  test('a retract-only op still names what it removes', () => {
    const op = decompose(
      makeOp('vcs:issueClaimRelease', {
        issueId: 'TRL-3',
        claimedLaneId: 'lane:x',
        claimedSessionId: 'session:x',
        claimedAt: '2026-03-29T00:00:00.000Z',
      }),
    );
    expect(op.deleteFacts).toHaveLength(3);
    expect(op.clearAttributes).toHaveLength(0);
  });

  test('generic store writes are left alone, even for a declared name', () => {
    const op = decompose(
      makeOp('vcs:storeAssert', {
        facts: [
          { e: 'note:1', a: 'title', v: 'first' },
          { e: 'note:1', a: 'title', v: 'second' },
          { e: 'note:1', a: 'tags', v: 'red' },
        ],
      }),
    );
    expect(op.addFacts).toHaveLength(3);
    expect(op.clearAttributes).toHaveLength(0);

    const store = new EAVStore();
    apply(store, 'vcs:storeAssert', {
      facts: [{ e: 'note:1', a: 'title', v: 'first' }],
    });
    apply(store, 'vcs:storeAssert', {
      facts: [{ e: 'note:1', a: 'title', v: 'second' }],
    });
    expect(values(store, 'note:1', 'title')).toEqual(['first', 'second']);
  });

  test('zone rename and grant set replace their previous value', () => {
    const store = new EAVStore();
    apply(store, 'vcs:zoneDefine', {
      zoneId: 'turtle://identity:did:key:owner/zone/z',
      zoneAlias: 'first',
    });
    apply(store, 'vcs:zoneRename', {
      zoneId: 'turtle://identity:did:key:owner/zone/z',
      zoneAlias: 'second',
      oldZoneAlias: 'first',
    });
    expect(values(store, 'zone:turtle://identity:did:key:owner/zone/z', 'alias')).toEqual([
      'second',
    ]);

    apply(store, 'vcs:grantSet', {
      zoneId: 'turtle://identity:did:key:owner/zone/z',
      grantPrincipal: 'identity:did:key:p',
      grantLevel: 1,
    });
    apply(store, 'vcs:grantSet', {
      zoneId: 'turtle://identity:did:key:owner/zone/z',
      grantPrincipal: 'identity:did:key:p',
      grantLevel: 2,
    });
    expect(
      values(store, 'zone:turtle://identity:did:key:owner/zone/z', grantAttribute('identity:did:key:p')),
    ).toEqual([2]);
  });
});
