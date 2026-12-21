/**
 * buildWip's blocked section (ADR 0070 d3, KRN-523).
 *
 * The bug this pins: blocked issues were filtered out of `next` and then never
 * reported anywhere, so a blocked issue was indistinguishable from one that
 * does not exist. `trellis wip` is the "what do I do next" surface; silently
 * omitting work from it is the failure, not the filtering itself.
 */
import { describe, expect, it } from 'vitest';
import { buildWip } from '../../src/operator/wip.js';
import type { OperatorEngine } from '../../src/operator/wip.js';

function engine(issues: Array<Record<string, unknown>>): OperatorEngine {
  return {
    listIssues: () => issues,
    listStoreEntities: () => [],
    getEavStore: () => ({ getLinksByEntityAndAttribute: () => [] }),
  };
}

const issue = (over: Record<string, unknown>) => ({
  id: 'X-1',
  status: 'backlog',
  priority: 'medium',
  title: 't',
  issueType: 'issue',
  isBlocked: false,
  blockedBy: [],
  ...over,
});

describe('buildWip blocked', () => {
  it('reports a blocked issue that is excluded from next', () => {
    const snap = buildWip(engine([
      issue({ id: 'A-1', isBlocked: true, blockedBy: ['B-1'] }),
      issue({ id: 'B-1', status: 'queue' }),
    ]));
    expect(snap.next.map((i) => i.id)).not.toContain('A-1');
    expect(snap.blocked).toHaveLength(1);
    expect(snap.blocked[0].issue.id).toBe('A-1');
    expect(snap.blocked[0].blockers[0].id).toBe('B-1');
  });

  it('resolves the blocker status so a closed blocker reads as clear', () => {
    const snap = buildWip(engine([
      issue({ id: 'A-1', isBlocked: true, blockedBy: ['B-1'] }),
      issue({ id: 'B-1', status: 'closed' }),
    ]));
    const b = snap.blocked[0];
    expect(b.blockers[0].status).toBe('closed');
    expect(b.blockers[0].isOpen).toBe(false);
    expect(b.stale).toBe(true);
  });

  it('does not mark a live blocker as stale', () => {
    const snap = buildWip(engine([
      issue({ id: 'A-1', isBlocked: true, blockedBy: ['B-1'] }),
      issue({ id: 'B-1', status: 'backlog' }),
    ]));
    expect(snap.blocked[0].stale).toBe(false);
    expect(snap.blocked[0].blockers[0].isOpen).toBe(true);
  });

  it('treats a missing blocker as open rather than hiding the dependency', () => {
    const snap = buildWip(engine([
      issue({ id: 'A-1', isBlocked: true, blockedBy: ['GONE-1'] }),
    ]));
    expect(snap.blocked[0].blockers[0].status).toBeUndefined();
    expect(snap.blocked[0].blockers[0].isOpen).toBe(true);
    expect(snap.blocked[0].stale).toBe(false);
  });

  it('does not list a closed issue as blocked', () => {
    const snap = buildWip(engine([
      issue({ id: 'A-1', status: 'closed', isBlocked: true, blockedBy: ['B-1'] }),
      issue({ id: 'B-1', status: 'queue' }),
    ]));
    expect(snap.blocked).toHaveLength(0);
  });

  it('includes a blocked issue even when isBlocked is unset but blockedBy is present', () => {
    // Defensive: the flag and the link list can disagree after a partial replay.
    const snap = buildWip(engine([
      issue({ id: 'A-1', isBlocked: false, blockedBy: ['B-1'] }),
      issue({ id: 'B-1', status: 'queue' }),
    ]));
    expect(snap.blocked.map((b) => b.issue.id)).toEqual(['A-1']);
  });

  it('orders blocked items by priority', () => {
    const snap = buildWip(engine([
      issue({ id: 'L-1', priority: 'low', isBlocked: true, blockedBy: ['B-1'] }),
      issue({ id: 'C-1', priority: 'critical', isBlocked: true, blockedBy: ['B-1'] }),
      issue({ id: 'B-1', status: 'queue' }),
    ]));
    expect(snap.blocked.map((b) => b.issue.id)).toEqual(['C-1', 'L-1']);
  });

  it('keeps the other sections unchanged', () => {
    const snap = buildWip(engine([
      issue({ id: 'A-1', status: 'in_progress' }),
      issue({ id: 'B-1', status: 'queue' }),
    ]));
    expect(snap.active.map((i) => i.id)).toEqual(['A-1']);
    expect(snap.queued.map((i) => i.id)).toEqual(['B-1']);
    expect(snap.blocked).toEqual([]);
  });
});
