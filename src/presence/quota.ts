/**
 * Agent quota availability (ADR 0066).
 *
 * A derived read over local, read-only quota facts. Like the liveness census
 * (ADR 0052), this is deliberately outside the op log: quota is ephemeral,
 * provider-owned state, not durable agent memory.
 *
 * Two rules keep this honest:
 *   1. Store raw facts only (percent, resetAt, when observed, where observed
 *      from). Never persist a "back online at" label — reset times decay, and
 *      a stored label drifts the moment it is written.
 *   2. Derive state and countdown at read time, with the same `now` the census
 *      uses for staleness. Verified harness reports beat inferred local caches.
 *
 * Nothing here touches the network or writes to the repo.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type QuotaState = 'ok' | 'near' | 'exhausted' | 'unknown';
export type QuotaSource =
  | 'heartbeat'
  | 'claude-usage-cache'
  | 'opencode-rate-limit'
  | 'unknown';
export type QuotaScope = 'session' | 'weekly' | 'account' | 'unknown';

/** One active provider limit, as reported by a harness or read from a cache. */
export interface QuotaLimit {
  kind: string;
  percent: number;
  severity?: string;
  resetsAt?: string;
  scope?: QuotaScope;
  isActive?: boolean;
}

/** Raw observation. No derived state lives here. */
export interface QuotaFact {
  percentUsed?: number;
  resetAt?: string;
  scope?: QuotaScope;
  /** When the fact was observed (not necessarily the read time). */
  observedAt: string;
  source: QuotaSource;
  /** True when the harness reported it; false when inferred from a local cache. */
  verified: boolean;
  severity?: string;
  limits?: QuotaLimit[];
  accountUuid?: string;
}

/** Read-time projection of a QuotaFact. Never stored. */
export interface QuotaView extends QuotaFact {
  state: QuotaState;
  /** Milliseconds until the binding limit resets; omitted once it has passed. */
  msUntilReset?: number;
}

export interface QuotaFacts {
  /** Claude Code's account-level cache, if present and parseable. */
  claude?: QuotaFact;
}

export interface QuotaReadOptions {
  /** Deterministic clock for tests; also used by the census for staleness. */
  now?: number;
  /** Override the Claude Code config path (tests / alternate profiles). */
  claudeCachePath?: string;
  includeClaudeCache?: boolean;
}

/** Default Claude Code config holding `cachedUsageUtilization`. */
export function claudeConfigPath(): string {
  return process.env.TRELLIS_CLAUDE_CONFIG ?? join(homedir(), '.claude.json');
}

interface ClaudeConfigFile {
  cachedUsageUtilization?: ClaudeUsageCache;
}

interface ClaudeUsageCache {
  fetchedAtMs?: number;
  accountUuid?: string;
  utilization?: {
    five_hour?: { utilization?: number; resets_at?: string | null; locked_reason?: string | null };
    seven_day?: { utilization?: number; resets_at?: string | null };
    limits?: Array<{
      kind?: string;
      percent?: number;
      severity?: string;
      resets_at?: string | null;
      scope?: string | null;
      is_active?: boolean;
    }>;
  };
}

/** Read Claude Code's local usage cache, or null when absent/corrupt. */
export function readClaudeUsageCache(path = claudeConfigPath()): ClaudeUsageCache | null {
  if (!existsSync(path)) return null;
  try {
    const config = JSON.parse(readFileSync(path, 'utf-8')) as ClaudeConfigFile;
    return config.cachedUsageUtilization ?? null;
  } catch {
    return null;
  }
}

function scopeForKind(kind: string | undefined): QuotaScope {
  if (!kind) return 'unknown';
  if (kind === 'session') return 'session';
  if (kind.startsWith('weekly')) return 'weekly';
  return 'account';
}

/**
 * Turn Claude's cached account utilization into a single binding fact.
 *
 * The binding limit is the active limit with the highest percent, tie-broken by
 * soonest reset. Claude Code already records the *current* account's usage; we
 * cannot prove an individual session is on that account, so this is inferred
 * (`verified: false`) and only fans out to Claude harness entries.
 */
export function quotaFromClaudeCache(
  cache: ClaudeUsageCache | null,
  now = Date.now(),
): QuotaFact | undefined {
  const util = cache?.utilization;
  if (!util) return undefined;

  const active = (util.limits ?? [])
    .filter((l) => l.is_active === true && typeof l.percent === 'number')
    .map((l) => ({
      kind: String(l.kind ?? 'unknown'),
      percent: Number(l.percent),
      severity: l.severity,
      resetsAt: l.resets_at ?? undefined,
      scope: scopeForKind(l.scope ?? l.kind),
      isActive: true,
    }))
    .sort((a, b) => {
      if (b.percent !== a.percent) return b.percent - a.percent;
      const ar = a.resetsAt ? Date.parse(a.resetsAt) : Number.POSITIVE_INFINITY;
      const br = b.resetsAt ? Date.parse(b.resetsAt) : Number.POSITIVE_INFINITY;
      return ar - br;
    });

  let binding = active[0];
  if (!binding) {
    // Older caches have only the two rolled-up windows.
    const candidates = [
      { key: 'five_hour', raw: util.five_hour },
      { key: 'seven_day', raw: util.seven_day },
    ].filter((c) => c.raw && typeof c.raw.utilization === 'number' && c.raw.utilization > 0);
    const best = candidates.sort(
      (a, b) => Number(b.raw?.utilization ?? 0) - Number(a.raw?.utilization ?? 0),
    )[0];
    if (!best?.raw) return undefined;
    binding = {
      kind: best.key,
      percent: Number(best.raw.utilization),
      severity: undefined,
      resetsAt: best.raw.resets_at ?? undefined,
      scope: best.key === 'five_hour' ? 'session' : 'weekly',
      isActive: true,
    };
  }

  const locked = util.five_hour?.locked_reason;
  const percent = binding.percent;
  return {
    percentUsed: percent,
    resetAt: binding.resetsAt,
    scope: binding.scope ?? 'account',
    severity: percent >= 100 || locked ? 'exhausted' : binding.severity,
    observedAt: new Date(cache?.fetchedAtMs ?? now).toISOString(),
    source: 'claude-usage-cache',
    verified: false,
    accountUuid: cache?.accountUuid,
    limits: active,
  };
}

/** Read all local quota facts once per census call. */
export function readQuotaFacts(opts: QuotaReadOptions = {}): QuotaFacts {
  const now = opts.now ?? Date.now();
  const facts: QuotaFacts = {};
  if (opts.includeClaudeCache !== false) {
    facts.claude = quotaFromClaudeCache(readClaudeUsageCache(opts.claudeCachePath), now);
  }
  return facts;
}

/** Precedence: harness-reported > inferred > absent; then newer observation. */
export function mergeQuotaFacts(base?: QuotaFact, overlay?: QuotaFact): QuotaFact | undefined {
  if (!overlay) return base;
  if (!base) return overlay;
  const rank = (f: QuotaFact) => (f.verified ? 2 : 1);
  if (rank(overlay) > rank(base)) return overlay;
  if (rank(overlay) < rank(base)) return base;
  const overAt = Date.parse(overlay.observedAt);
  const baseAt = Date.parse(base.observedAt);
  return Number.isFinite(overAt) && Number.isFinite(baseAt) && overAt < baseAt ? base : overlay;
}

/**
 * Derive the read-time view. A reset time in the past means the limit rolled
 * over: the fact stays in JSON for provenance, but the state is `ok`.
 */
export function deriveQuota(fact?: QuotaFact, now = Date.now()): QuotaView | undefined {
  if (!fact) return undefined;
  const resetMs = fact.resetAt ? Date.parse(fact.resetAt) : Number.NaN;
  if (Number.isFinite(resetMs) && resetMs <= now) {
    return { ...fact, state: 'ok' };
  }

  const percent = fact.percentUsed;
  let state: QuotaState = 'unknown';
  if (typeof percent === 'number') {
    if (percent >= 100 || fact.severity === 'exhausted') state = 'exhausted';
    else if (percent >= 90 || fact.severity === 'critical') state = 'near';
    else state = 'ok';
  } else if (fact.severity === 'critical' || fact.severity === 'exhausted') {
    // `critical` is a provider severity label, not a QuotaState; near is the
    // closest read-time projection when no percentage was reported.
    state = fact.severity === 'exhausted' ? 'exhausted' : 'near';
  }

  return {
    ...fact,
    state,
    msUntilReset: Number.isFinite(resetMs) ? resetMs - now : undefined,
  };
}

/** Resolve one census entry's quota from its heartbeat fact + local caches. */
export function quotaForAgent(
  agent: { harness?: string; quotaFact?: QuotaFact },
  facts: QuotaFacts,
  now = Date.now(),
): QuotaView | undefined {
  let fact = agent.quotaFact;
  if (agent.harness === 'claude') {
    fact = mergeQuotaFacts(facts.claude, fact);
  }
  return deriveQuota(fact, now);
}

/** Counts for the `trellis agents` summary line / JSON envelope. */
export function summarizeQuota(
  entries: Array<{ quota?: QuotaView }>,
  now = Date.now(),
): { out: number; near: number; ok: number; unknown: number; nextResetAt?: string } {
  const summary = { out: 0, near: 0, ok: 0, unknown: 0 } as {
    out: number;
    near: number;
    ok: number;
    unknown: number;
    nextResetAt?: string;
  };
  let nextResetMs = Number.POSITIVE_INFINITY;
  for (const e of entries) {
    const state = e.quota?.state ?? 'unknown';
    if (state === 'exhausted') summary.out += 1;
    else if (state === 'near') summary.near += 1;
    else if (state === 'ok') summary.ok += 1;
    else summary.unknown += 1;
    const resetMs = e.quota?.resetAt ? Date.parse(e.quota.resetAt) : Number.NaN;
    if (Number.isFinite(resetMs) && resetMs > now && resetMs < nextResetMs) {
      nextResetMs = resetMs;
      summary.nextResetAt = e.quota?.resetAt;
    }
  }
  return summary;
}

/**
 * CLI filter. Bare `--quota` means "needs attention" (out or near);
 * `--quota=out|near|ok|unknown|all` selects one state (or everything).
 */
export function filterByQuota<T extends { quota?: QuotaView }>(
  entries: T[],
  filter: string | boolean | undefined,
): T[] {
  if (filter === undefined || filter === false || filter === 'all') return entries;
  const raw = filter === true ? 'attention' : String(filter);
  // CLI-friendly alias: `--quota=out` reads better than `--quota=exhausted`.
  const wanted = raw === 'out' ? 'exhausted' : raw;
  return entries.filter((e) => {
    const state = e.quota?.state ?? 'unknown';
    return wanted === 'attention'
      ? state === 'exhausted' || state === 'near'
      : state === wanted;
  });
}
