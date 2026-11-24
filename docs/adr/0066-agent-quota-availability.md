# ADR 0066: Agent quota availability; "who is out of usage, and when are they back"

> **Terminology:** **Quota** = provider-owned plan/rate capacity, not a Trellis
> entity. **Fact** = a raw, local observation (percent used, reset time, when
> observed, where observed from). **View** = the read-time projection of a fact
> into a state plus a countdown. **Verified** = the harness reported the fact;
> **inferred** = Trellis read it from a local harness cache and cannot prove it
> applies to this session.

**Status:** Proposed  
**Date:** 2026-11-23  
**Depends on:** [0024](./0024-ambient-agent-presence.md) (presence ledger),
[0052](./0052-agent-liveness-census.md) (liveness census),
[0051](./0051-session-metrics.md) (per-turn usage),
[0041](./0041-adoption-signal-without-silent-telemetry.md) (no silent telemetry)  
**Impacted components:** `src/presence/quota.ts` (new), `src/presence/ledger.ts`,
`src/presence/census.ts`, `src/cli/index.ts`, `agent-ops` OpenCode plugin

## Context

`trellis who --census` and `trellis agents` (ADR 0052) answer "who is working
right now" from a derived read over presence and harness-native activity.
`recordSessionUsage()` / ADR 0051 record tokens and cost retrospectively.
Neither answers a common operator question: **which agents are out of usage,
and how long before they are back?**

Claude Code already caches account-level utilization and a weekly reset time in
`~/.claude.json` → `cachedUsageUtilization`. Nothing reads it. OpenCode has no
persisted quota record, but its plugin sees rate-limit error events.

The tempting design — a maintained `agentStatus` field with a `backOnlineAt`
label — is wrong for three reasons:

1. **It decays.** A stored "back at 06:59Z" is stale the instant it is written.
2. **It conflates axes.** Liveness (is the session active?), task state (what is
   it doing?), and availability (can it call the provider?) are independent.
3. **It invents durable state.** Quota is provider-owned and ephemeral; it does
   not belong in the op log, milestones, or the garden (ADR 0024/0041).

## Decision

### 1. Derived read over durable entity

Quota is a projection in the census, not a stored agent attribute. Add
`src/presence/quota.ts` with:

- `QuotaFact` — raw observation only: `percentUsed`, `resetAt`, `scope`,
  `observedAt`, `source`, `verified`, `severity`, `limits`, `accountUuid`.
- `QuotaView extends QuotaFact` — adds `state` (`ok | near | exhausted |
  unknown`) and `msUntilReset`.
- `readQuotaFacts()`, `quotaForAgent()`, `deriveQuota()`,
  `mergeQuotaFacts()`, `summarizeQuota()`, `filterByQuota()`.

`PresenceInfo.quota?: QuotaFact` (ledger, ADR 0024) is the harness-write path —
the heartbeat file is already ephemeral and gitignored. `CensusAgent.quota?:
QuotaView` (ADR 0052) is the derived projection. `CensusAgent.quotaFact` carries
the raw observation for merge precedence.

**No "back online at" field is ever persisted.** `msUntilReset` is recomputed on
every `readCensus()` call using the same `now` used for staleness, so tests are
deterministic and a reset time in the past retires to `ok` automatically.

### 2. Three orthogonal axes

| Axis | Field | Question |
| --- | --- | --- |
| Liveness | `CensusAgent.lastActivity` | Is the session working right now? |
| Task | `CensusAgent.task` / `laneId` / `issueId` | What is it doing? |
| Availability | `CensusAgent.quota` | Can it still call the provider? |

There is no single `status` field that mixes them. `status: active|idle|away`
on the heartbeat remains a self-reported liveness signal only.

### 3. Local, read-only, best-effort adapters

| Source | Adapter | Verified | Scope |
| --- | --- | --- | --- |
| Heartbeat `quota` field | `fromLedger` → `quotaFact` | ✅ | session |
| `~/.claude.json` → `cachedUsageUtilization` | `readQuotaFacts().claude` | ❌ inferred | account |
| OpenCode `session.error` 429/rate-limit | plugin writes heartbeat `quota` | ✅ | session |

No network calls. Calling provider usage APIs would require a separate ADR
because it breaks the local-only rule in ADR 0041/0052.

Claude mapping: filter `limits[]` to `is_active === true`; the **binding** limit
is the highest `percent`, tie-broken by soonest `resets_at`. (Today: inactive
`session` 0%, active `weekly_all` 99% critical, resetting
`2026-11-24T06:59:59Z`.) Fall back to the rolled-up `five_hour` / `seven_day`
windows when `limits[]` is empty. The account-level fact fans out **only** to
`harness === 'claude'` census entries. `extra_usage.disabled_reason ===
'out_of_credits'` is a spend-credit signal and is not mapped to plan exhaustion.

### 4. State derivation and precedence

```
resetAt <= now                      → ok (countdown cleared)
percent >= 100 | severity exhausted → exhausted
percent >= 90  | severity critical  → near
otherwise                           → ok / unknown (no fact)
```

Merge precedence: **verified > inferred**, then newer `observedAt`. A session-
level verified fact always beats the account-level inferred cache. Only `ok`,
`near`, and `exhausted` get a human-visible badge; `unknown` appears in JSON
only, to keep the roster scan clean.

### 5. CLI surface

`trellis agents --quota[=out|near|ok|unknown|all]` and
`trellis who --census --quota[=...]` (bare flag = out or near) filter the roster.
`--json` adds a per-agent `quota` object and a `quotaSummary` envelope
(`out`, `near`, `ok`, `unknown`, `nextResetAt`). Text output shows actionable
badges, e.g.:

```
  opencode tester · 2m ago ⛔ quota out · back in 3h12m (06:59Z)
  claude   tester · 5m ago ⚠ quota 99% · resets in 3h12m (06:59Z)

  Quota: 1 out of usage · 1 near limit · next reset in 3h12m (...)
```

### 6. Harness hook

In `agent-ops` OpenCode plugin, `quotaFromRateLimitEvent()` stringifies
`session.error` payloads, matches 429/rate-limit/quota signals, and extracts a
`resets_at` or `retryAfter` (epoch-ms, ms duration, or seconds duration). The
resulting verified `QuotaFact` is written into the session heartbeat and
preserved across per-turn refreshes until its reset time passes. A parse miss
leaves quota `unknown`; nothing is ever blocked or thrown.

## Consequences

- **Positive:** Directly answers the operator question from one derived read;
  no new durable entity, no op-log writes, no provider API calls.
- **Positive:** Verified harness facts and inferred caches are kept distinct;
  a single account cache cannot masquerade as per-session truth.
- **Negative:** "Back online" is the provider's reset time, not a guarantee —
  extra usage credits or low-priority routing can change effective availability.
- **Negative:** Multi-account setups need an explicit session→account mapping;
  today there is one Claude account per host.
- **Follow-up:** ADR 0051's per-turn cost rollups could feed a *spend* limit
  view, but that is a separate axis from plan quota.

## Alternatives considered

- **Maintained `agentStatus` + `backOnlineAt` field:** rejected — decays,
  conflates axes, and creates durable provider state in a local-first repo.
- **Poll provider usage APIs:** rejected for this ADR — breaks the no-network
  rule (ADR 0041/0052); revisit as its own ADR.
- **Reuse `recordSessionUsage()` alone:** insufficient — retrospective tokens
  cannot tell you a limit was hit or when it resets.
