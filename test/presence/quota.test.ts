import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  deriveQuota,
  filterByQuota,
  mergeQuotaFacts,
  quotaForAgent,
  quotaFromClaudeCache,
  readClaudeUsageCache,
  readQuotaFacts,
  summarizeQuota,
  type QuotaFact,
  type QuotaView,
} from '../../src/presence/quota.js';
import { writeHeartbeat } from '../../src/presence/ledger.js';
import { readCensus } from '../../src/presence/census.js';

const NOW = Date.UTC(2026, 10, 23, 18, 0, 0); // 2026-11-23T18:00:00Z
const RESET = new Date(NOW + 3 * 3_600_000 + 12 * 60_000).toISOString();
const PAST = new Date(NOW - 60_000).toISOString();

function claudeConfig(overrides: {
  percent?: number;
  severity?: string;
  resetsAt?: string | null;
  locked?: string | null;
  active?: boolean;
  fetchedAtMs?: number;
} = {}) {
  const percent = overrides.percent ?? 99;
  return {
    cachedUsageUtilization: {
      fetchedAtMs: overrides.fetchedAtMs ?? NOW,
      accountUuid: 'test-account',
      utilization: {
        five_hour: {
          utilization: 0,
          resets_at: null,
          locked_reason: overrides.locked ?? null,
        },
        seven_day: {
          utilization: percent,
          resets_at: overrides.resetsAt === undefined ? RESET : overrides.resetsAt,
        },
        limits: [
          {
            kind: 'session',
            percent: 0,
            severity: 'normal',
            resets_at: null,
            scope: null,
            is_active: false,
          },
          {
            kind: 'weekly_all',
            percent,
            severity: overrides.severity ?? 'critical',
            resets_at: overrides.resetsAt === undefined ? RESET : overrides.resetsAt,
            scope: null,
            is_active: overrides.active ?? true,
          },
        ],
      },
    },
  };
}

const verifiedFact: QuotaFact = {
  percentUsed: 100,
  resetAt: RESET,
  scope: 'session',
  severity: 'exhausted',
  observedAt: new Date(NOW + 1000).toISOString(),
  source: 'opencode-rate-limit',
  verified: true,
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), `trellis-quota--${process.pid}-`));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('quotaFromClaudeCache', () => {
  it('picks the active binding limit and reports it as inferred', () => {
    const fact = quotaFromClaudeCache(claudeConfig().cachedUsageUtilization, NOW);
    expect(fact).toBeDefined();
    expect(fact!.percentUsed).toBe(99);
    expect(fact!.resetAt).toBe(RESET);
    expect(fact!.scope).toBe('weekly');
    expect(fact!.severity).toBe('critical');
    expect(fact!.source).toBe('claude-usage-cache');
    expect(fact!.verified).toBe(false);
    expect(fact!.limits).toHaveLength(1); // only the active limit
    expect(fact!.accountUuid).toBe('test-account');
  });

  it('falls back to rolled-up windows when no active limits are listed', () => {
    const cache = claudeConfig().cachedUsageUtilization;
    cache.utilization.limits = [];
    const fact = quotaFromClaudeCache(cache, NOW);
    expect(fact?.scope).toBe('weekly');
    expect(fact?.percentUsed).toBe(99);
  });

  it('returns undefined for an empty cache', () => {
    expect(quotaFromClaudeCache(null, NOW)).toBeUndefined();
    expect(quotaFromClaudeCache({}, NOW)).toBeUndefined();
  });
});

describe('deriveQuota', () => {
  it('classifies >=90% as near with a countdown', () => {
    const view = deriveQuota(quotaFromClaudeCache(claudeConfig().cachedUsageUtilization, NOW), NOW);
    expect(view?.state).toBe('near');
    expect(view?.msUntilReset).toBe(3 * 3_600_000 + 12 * 60_000);
  });

  it('classifies 100% or a locked reason as exhausted', () => {
    const full = quotaFromClaudeCache(claudeConfig({ percent: 100 }).cachedUsageUtilization, NOW);
    expect(deriveQuota(full, NOW)?.state).toBe('exhausted');
    const locked = quotaFromClaudeCache(claudeConfig({ percent: 40, locked: 'usage_limit' }).cachedUsageUtilization, NOW);
    expect(deriveQuota(locked, NOW)?.state).toBe('exhausted');
  });

  it('retires an elapsed reset to ok with no countdown', () => {
    const fact: QuotaFact = {
      percentUsed: 100,
      severity: 'exhausted',
      resetAt: PAST,
      observedAt: new Date(NOW - 120_000).toISOString(),
      source: 'heartbeat',
      verified: true,
    };
    const view = deriveQuota(fact, NOW);
    expect(view?.state).toBe('ok');
    expect(view?.msUntilReset).toBeUndefined();
    // Raw fact is preserved for provenance.
    expect(view?.percentUsed).toBe(100);
  });

  it('treats no fact as no view', () => {
    expect(deriveQuota(undefined, NOW)).toBeUndefined();
  });
});

describe('mergeQuotaFacts / quotaForAgent', () => {
  it('verified heartbeat beats inferred cache regardless of age', () => {
    const inferred: QuotaFact = {
      ...verifiedFact,
      verified: false,
      source: 'claude-usage-cache',
      observedAt: new Date(NOW + 5000).toISOString(),
    };
    expect(mergeQuotaFacts(inferred, verifiedFact)).toBe(verifiedFact);
    expect(mergeQuotaFacts(verifiedFact, inferred)).toBe(verifiedFact);
  });

  it('newer observation wins among equally verified facts', () => {
    const older = { ...verifiedFact, observedAt: new Date(NOW - 1000).toISOString() };
    expect(mergeQuotaFacts(older, verifiedFact)).toBe(verifiedFact);
    expect(mergeQuotaFacts(verifiedFact, older)).toBe(verifiedFact);
  });

  it('fans the Claude cache out only to Claude harness entries', () => {
    const facts = {
      claude: quotaFromClaudeCache(claudeConfig().cachedUsageUtilization, NOW),
    };
    expect(quotaForAgent({ harness: 'claude' }, facts, NOW)?.state).toBe('near');
    expect(quotaForAgent({ harness: 'opencode' }, facts, NOW)).toBeUndefined();
  });

  it('a verified heartbeat on a Claude agent overrides the inferred cache', () => {
    const facts = {
      claude: quotaFromClaudeCache(claudeConfig().cachedUsageUtilization, NOW),
    };
    const view = quotaForAgent({ harness: 'claude', quotaFact: verifiedFact }, facts, NOW);
    expect(view?.source).toBe('opencode-rate-limit');
    expect(view?.state).toBe('exhausted');
  });
});

describe('readQuotaFacts', () => {
  it('returns unknown-friendly empty facts for a missing cache', () => {
    expect(readQuotaFacts({ now: NOW, claudeCachePath: join(root, 'missing.json') }).claude).toBeUndefined();
  });

  it('reads a real-shaped Claude config without throwing', () => {
    const p = join(root, '.claude.json');
    writeFileSync(p, JSON.stringify(claudeConfig()));
    expect(readClaudeUsageCache(p)?.accountUuid).toBe('test-account');
    const facts = readQuotaFacts({ now: NOW, claudeCachePath: p });
    expect(facts.claude?.percentUsed).toBe(99);
  });

  it('ignores malformed JSON', () => {
    const p = join(root, 'bad.json');
    writeFileSync(p, '{not json');
    expect(readClaudeUsageCache(p)).toBeNull();
  });
});

describe('filterByQuota / summarizeQuota', () => {
  const entries: Array<{ quota?: QuotaView }> = [
    { quota: deriveQuota(verifiedFact, NOW) },
    { quota: deriveQuota(quotaFromClaudeCache(claudeConfig().cachedUsageUtilization, NOW), NOW) },
    { quota: deriveQuota({ ...verifiedFact, percentUsed: 10, severity: 'normal' }, NOW) },
    {},
  ];

  it('bare filter selects out or near; explicit selects one state', () => {
    expect(filterByQuota(entries, true)).toHaveLength(2);
    expect(filterByQuota(entries, 'out')).toHaveLength(1);
    expect(filterByQuota(entries, 'near')).toHaveLength(1);
    expect(filterByQuota(entries, 'all')).toHaveLength(4);
    expect(filterByQuota(entries, undefined)).toHaveLength(4);
  });

  it('summarizes counts and next reset without a clock dependency', () => {
    const s = summarizeQuota(entries, NOW);
    expect(s).toMatchObject({ out: 1, near: 1, ok: 1, unknown: 1 });
    expect(s.nextResetAt).toBe(RESET);
  });
});

describe('readCensus quota projection', () => {
  it('derives quota at read time with no persisted state', async () => {
    const cachePath = join(root, '.claude.json');
    writeFileSync(cachePath, JSON.stringify(claudeConfig()));

    // A Claude session heartbeat with no raw quota fact still inherits the
    // account-level inference, and the derived view is never written back.
    const startedAt = new Date(NOW - 60_000).toISOString();
    writeHeartbeat(root, {
      sessionId: 'claude:sess-quota',
      agentId: 'agent:test',
      displayName: 'tester',
      client: 'claude',
      harness: 'claude',
      dir: root,
      status: 'active',
      startedAt,
      lastHeartbeat: startedAt,
    });

    const entries = await readCensus(root, {
      now: NOW,
      claudeCachePath: cachePath,
      opencodeDbPath: join(root, 'missing.db'),
      claudeProjectsDir: join(root, 'empty-projects'),
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].quota?.state).toBe('near');
    expect(entries[0].quota?.verified).toBe(false);
    expect(entries[0].quota?.msUntilReset).toBe(3 * 3_600_000 + 12 * 60_000);
    expect(entries[0].quotaFact).toBeUndefined();
  });

  it('disable flag suppresses the Claude cache adapter', async () => {
    const cachePath = join(root, '.claude.json');
    writeFileSync(cachePath, JSON.stringify(claudeConfig()));
    mkdirSync(join(root, 'empty-projects'), { recursive: true });
    const startedAt = new Date(NOW - 1000).toISOString();
    writeHeartbeat(root, {
      sessionId: 'claude:sess-quota',
      agentId: 'agent:test',
      displayName: 'tester',
      client: 'claude',
      harness: 'claude',
      status: 'active',
      startedAt,
      lastHeartbeat: startedAt,
    });
    const entries = await readCensus(root, {
      now: NOW,
      claudeCachePath: cachePath,
      includeClaudeQuota: false,
      opencodeDbPath: join(root, 'missing.db'),
      claudeProjectsDir: join(root, 'empty-projects'),
    });
    expect(entries[0].quota).toBeUndefined();
  });
});
