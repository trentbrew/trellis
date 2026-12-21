/**
 * Decisions as derived reads (ADR 0070 d2/d3, KRN-523).
 *
 * The parser is deliberately tolerant, which makes it exactly the kind of code
 * that regresses silently: a header form stops matching and the decision just
 * reads as `unknown` instead of throwing. These tests pin every header form the
 * repo actually contains, plus the dependency reads that make ADR debt visible.
 */
import { describe, expect, it } from 'vitest';
import {
  parseDecisionMarkdown,
  decisionDependents,
  openDecisionsWithDependents,
  type DecisionRef,
} from '../../src/operator/decisions.js';

const CURRENT = `# ADR 0070: Amendment and decisions

**Status:** Proposed
**Date:** 2026-12-21
**Depends on:** [0068](./0068-x.md) (substrate), [0047](./0047-y.md) (rules)
**Supersedes:** nothing
**Superseded by:**

## Context

Body text mentioning 0099 should not become a dependency.
`;

// Older files put the colon outside the bold. Three files in the repo do this.
const OLDER = `# ADR 0027: Realtime Full-State Sync

**Status**: Accepted
**Date**: 2026-07-24
**Context**: Trellis 3.4.1+

## Problem Statement
`;

const PLAIN = `# ADR 0003: Something

Status: Superseded
Date: 2026-01-01
`;

describe('parseDecisionMarkdown', () => {
  it('reads the current bold-colon-inside header form', () => {
    const d = parseDecisionMarkdown(CURRENT, 'docs/adr/0070-amendment.md');
    expect(d).not.toBeNull();
    expect(d!.number).toBe('0070');
    expect(d!.id).toBe('decision:0070');
    expect(d!.title).toBe('Amendment and decisions');
    expect(d!.status).toBe('proposed');
    expect(d!.date).toBe('2026-12-21');
  });

  it('reads the older bold-colon-outside form', () => {
    const d = parseDecisionMarkdown(OLDER, 'docs/adr/0027-realtime.md');
    expect(d!.status).toBe('accepted');
    expect(d!.date).toBe('2026-07-24');
  });

  it('reads a plain header form', () => {
    const d = parseDecisionMarkdown(PLAIN, 'docs/adr/0003-something.md');
    expect(d!.status).toBe('superseded');
  });

  it('does not leak body numbers into dependsOn', () => {
    const d = parseDecisionMarkdown(CURRENT, 'docs/adr/0070-amendment.md');
    expect(d!.dependsOn).toEqual(['0068', '0047']);
    expect(d!.dependsOn).not.toContain('0099');
  });

  it('never treats a decision as depending on itself', () => {
    const selfRef = `# ADR 0050: Self\n\n**Status:** Proposed\n**Depends on:** [0050](./0050-x.md)\n`;
    const d = parseDecisionMarkdown(selfRef, 'docs/adr/0050-self.md');
    expect(d!.dependsOn).toEqual([]);
  });

  it('leaves supersededBy absent for the scaffold placeholder', () => {
    const d = parseDecisionMarkdown(CURRENT, 'docs/adr/0070-amendment.md');
    // "Superseded by:" is empty, so no number is invented.
    expect(d!.supersededBy).toBeUndefined();
  });

  it('reads supersededBy when a real number is declared', () => {
    const replaced = `# ADR 0012: Old\n\n**Status:** Superseded\n**Superseded by:** [0031](./0031-new.md)\n`;
    const d = parseDecisionMarkdown(replaced, 'docs/adr/0012-old.md');
    expect(d!.supersededBy).toBe('0031');
  });

  it('returns null for a file that is not numbered', () => {
    expect(parseDecisionMarkdown('# Notes\n', 'docs/adr/README.md')).toBeNull();
  });

  it('reports unknown status rather than throwing', () => {
    const d = parseDecisionMarkdown('# ADR 0009: Odd\n\n**Status:** Whatever\n', 'docs/adr/0009-odd.md');
    expect(d!.status).toBe('unknown');
  });
});

const DECISIONS: DecisionRef[] = [
  {
    number: '0070', id: 'decision:0070', title: 'Amendment', status: 'proposed',
    relPath: 'docs/adr/0070.md', dependsOn: [], supersedes: [], amends: [],
  },
  {
    number: '0071', id: 'decision:0071', title: 'Depends on 0070', status: 'proposed',
    relPath: 'docs/adr/0071.md', dependsOn: ['0070'], supersedes: [], amends: [],
  },
  {
    number: '0072', id: 'decision:0072', title: 'Also depends on 0070', status: 'accepted',
    relPath: 'docs/adr/0072.md', dependsOn: ['0070'], supersedes: [], amends: [],
  },
];

describe('decisionDependents', () => {
  it('finds every decision that depends on one decision', () => {
    const rel = decisionDependents(DECISIONS, '0070');
    expect(rel.dependedOnBy.sort()).toEqual(['0071', '0072']);
  });

  it('returns empty reverse edges for a leaf decision', () => {
    expect(decisionDependents(DECISIONS, '0072').dependedOnBy).toEqual([]);
  });
});

describe('openDecisionsWithDependents', () => {
  it('surfaces proposed decisions that others wait on, most-blocking first', () => {
    const open = openDecisionsWithDependents(DECISIONS);
    // 0070 unblocks two; 0071 is proposed but unblocks nothing.
    expect(open.map((o) => o.decision.number)).toEqual(['0070', '0071']);
    expect(open[0].dependedOnBy.sort()).toEqual(['0071', '0072']);
    expect(open[1].dependedOnBy).toEqual([]);
  });

  it('does not report an accepted decision as open debt', () => {
    const open = openDecisionsWithDependents(DECISIONS);
    expect(open.map((o) => o.decision.number)).not.toContain('0072');
  });

  it('sorts by how much each decision unblocks', () => {
    const many: DecisionRef[] = [
      { number: '0100', id: 'decision:0100', title: 'a', status: 'proposed', relPath: '', dependsOn: [], supersedes: [], amends: [] },
      { number: '0101', id: 'decision:0101', title: 'b', status: 'proposed', relPath: '', dependsOn: [], supersedes: [], amends: [] },
      { number: '0102', id: 'decision:0102', title: 'c', status: 'proposed', relPath: '', dependsOn: ['0100'], supersedes: [], amends: [] },
      { number: '0103', id: 'decision:0103', title: 'd', status: 'proposed', relPath: '', dependsOn: ['0100'], supersedes: [], amends: [] },
      { number: '0104', id: 'decision:0104', title: 'e', status: 'proposed', relPath: '', dependsOn: ['0101'], supersedes: [], amends: [] },
    ];
    const open = openDecisionsWithDependents(many);
    expect(open[0].decision.number).toBe('0100');
    expect(open[0].dependedOnBy).toHaveLength(2);
  });
});
