/**
 * Decision Traces Module
 *
 * Auto-captures agent decision traces from MCP tool invocations as
 * first-class Decision entities in the EAV store.
 *
 * Public API:
 * - recordDecision()   — persist a decision as a vcs:decisionRecord op
 * - queryDecisions()   — filter/list decisions from the EAV store
 * - getDecisionChain() — all decisions that affected a given entity
 * - HookRegistry       — pre/post hook registration for external harnesses
 * - wrapToolHandler()  — MCP middleware for auto-capture
 */

export { HookRegistry } from './hooks.js';
export {
  wrapToolHandler,
  type ToolHandler,
  type DecisionRecorder,
  type AutoCaptureOpts,
} from './auto-capture.js';
export type {
  Decision,
  DecisionInput,
  DecisionFilter,
  DecisionContext,
  DecisionEnrichment,
  DecisionPreHook,
  DecisionPostHook,
} from './types.js';
export {
  summarizeDecisions,
  classifySummary,
  stableInputKey,
  percentile,
  median,
  parseTimeArg,
  emptyClassCounts,
  type StatsReport,
  type StatsGroup,
  type RepeatPattern,
  type SummaryClass,
  type ClassCounts,
} from './stats.js';

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { createVcsOp } from '../vcs/ops.js';
import { decisionEntityId } from '../vcs/types.js';
import type { VcsOp } from '../vcs/types.js';
import type { EngineContext } from '../vcs/engine-context.js';
import type { Decision, DecisionInput, DecisionFilter } from './types.js';

// ---------------------------------------------------------------------------
// Sequential Decision ID (file-based, matching issue counter pattern)
// ---------------------------------------------------------------------------

function getDecisionCounterPath(rootPath: string): string {
  return join(rootPath, '.trellis', 'decision-counter.json');
}

function nextDecisionId(rootPath: string): string {
  const counterPath = getDecisionCounterPath(rootPath);
  let counter = 0;
  if (existsSync(counterPath)) {
    try {
      counter = JSON.parse(readFileSync(counterPath, 'utf-8')).counter ?? 0;
    } catch {}
  }
  counter++;
  const dir = dirname(counterPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(counterPath, JSON.stringify({ counter }, null, 2));
  return `DEC-${counter}`;
}

// ---------------------------------------------------------------------------
// Record
// ---------------------------------------------------------------------------

/**
 * Record a decision trace as a vcs:decisionRecord op.
 */
export async function recordDecision(
  ctx: EngineContext,
  rootPath: string,
  input: DecisionInput,
): Promise<VcsOp> {
  const id = nextDecisionId(rootPath);

  const op = await createVcsOp('vcs:decisionRecord', {
    agentId: ctx.agentId,
    previousHash: ctx.getLastOp()?.hash,
    vcs: {
      decisionId: id,
      decisionToolName: input.toolName,
      decisionToolInput: input.input ? JSON.stringify(input.input) : undefined,
      decisionToolOutput: input.outputSummary,
      decisionContext: input.context,
      decisionRationale: input.rationale,
      decisionAlternatives: input.alternatives
        ? JSON.stringify(input.alternatives)
        : undefined,
      decisionOk: input.ok,
      decisionErrorKind: input.errorKind,
      decisionDurationMs: input.durationMs,
      decisionResultBytes: input.resultBytes,
      decisionResultRows: input.resultRows,
      decisionSessionId: input.sessionId,
      decisionIssueId: input.issueId,
      decisionLaneId: input.laneId,
      decisionQueryShape: input.queryShape,
    },
  });
  await ctx.applyOp(op);

  // Store related entity links as durable ops (vcs:storeLink) — a bare
  // ctx.store.addLinks would bypass the op log and vanish on reload, so
  // getDecisionChain would return nothing in a fresh process (TRL-219).
  if (input.relatedEntities?.length) {
    const links = input.relatedEntities.map((target) => ({
      e1: decisionEntityId(id),
      a: 'relatedTo',
      e2: target,
    }));
    const linkOp = await createVcsOp('vcs:storeLink', {
      agentId: ctx.agentId,
      previousHash: ctx.getLastOp()?.hash,
      vcs: { links, provenance: ctx.provenance },
    });
    await ctx.applyOp(linkOp);
  }

  return op;
}

// ---------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------

/**
 * Build a Decision from EAV facts for a given entity ID.
 */
function buildDecision(
  ctx: EngineContext,
  entityId: string,
  opts: { includeRelated?: boolean } = {},
): Decision {
  const facts = ctx.store.getFactsByEntity(entityId);
  const get = (a: string) => {
    const matches = facts.filter((f) => f.a === a);
    return matches.length > 0
      ? (matches[matches.length - 1].v as string)
      : undefined;
  };

  // Related links cost a full scan of the link table; callers that only need
  // timings/counts (decision stats) opt out.
  const related =
    opts.includeRelated === false
      ? []
      : ctx.store
          .getLinksByAttribute('relatedTo')
          .filter((l) => l.e1 === entityId)
          .map((l) => l.e2);

  const bareId = entityId.replace(/^decision:/, '');

  // toolInput is stored as a JSON string by recordDecision. It is sanitized at
  // capture, but malformed/legacy rows must not break queries.
  const inputRaw = get('toolInput');
  let input: Record<string, unknown> | undefined;
  if (inputRaw !== undefined) {
    try {
      const parsed = JSON.parse(inputRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        input = parsed as Record<string, unknown>;
      }
    } catch {
      input = undefined;
    }
  }

  const alternativesRaw = get('alternatives');
  let alternatives: string[] | undefined;
  if (alternativesRaw) {
    try {
      alternatives = JSON.parse(alternativesRaw);
    } catch {
      alternatives = [alternativesRaw];
    }
  }

  const confidenceRaw = get('confidence');
  const confidence =
    confidenceRaw !== undefined ? parseFloat(confidenceRaw) : undefined;

  const bool = (a: string): boolean | undefined => {
    const raw = get(a);
    if (typeof raw === 'boolean') return raw;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return undefined;
  };
  const num = (a: string): number | undefined => {
    const raw = get(a);
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
  };
  const str = (a: string): string | undefined => {
    const raw = get(a);
    return typeof raw === 'string' && raw.trim() ? raw : undefined;
  };

  return {
    id: bareId,
    toolName: get('toolName') ?? '',
    input,
    outputSummary: get('outputSummary'),
    ok: bool('ok'),
    errorKind: str('errorKind') as Decision['errorKind'],
    durationMs: num('durationMs'),
    resultBytes: num('resultBytes'),
    resultRows: num('resultRows'),
    sessionId: str('sessionId'),
    issueId: str('issueId'),
    laneId: str('laneId'),
    queryShape: str('queryShape'),
    context: get('context'),
    rationale: get('rationale'),
    alternatives,
    confidence,
    createdAt: get('createdAt'),
    createdBy: get('createdBy'),
    relatedEntities: related,
    // ADR-shaped fields (ADR 0070 d2). `source` is explicit on entities the
    // migration wrote, and inferred as `trace` otherwise so pre-existing
    // decision entities keep their meaning.
    source: (get('source') as Decision['source']) ?? 'trace',
    number: str('number'),
    title: str('title'),
    status: str('status') as Decision['status'],
    date: str('date'),
    adrPath: str('adrPath'),
  };
}

/**
 * Query decisions with optional filters.
 */
export function queryDecisions(
  ctx: EngineContext,
  filter?: DecisionFilter,
): Decision[] {
  const decisionFacts = ctx.store
    .getFactsByAttribute('type')
    .filter((f) => f.v === 'Decision');

  let decisions = decisionFacts.map((f) =>
    buildDecision(ctx, f.e, { includeRelated: filter?.includeRelated }),
  );

  if (filter?.toolPattern) {
    const pattern = filter.toolPattern;
    const regex = pattern.includes('*')
      ? new RegExp(
          `^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`,
        )
      : null;
    decisions = decisions.filter((d) =>
      regex ? regex.test(d.toolName) : d.toolName === pattern,
    );
  }

  if (filter?.source) {
    decisions = decisions.filter((d) => (d.source ?? 'trace') === filter.source);
  }

  if (filter?.status) {
    decisions = decisions.filter((d) => d.status === filter.status);
  }

  if (filter?.agentId) {
    decisions = decisions.filter((d) => d.createdBy === filter.agentId);
  }

  if (filter?.since) {
    const since = new Date(filter.since).getTime();
    decisions = decisions.filter(
      (d) => d.createdAt && new Date(d.createdAt).getTime() >= since,
    );
  }

  if (filter?.until) {
    const until = new Date(filter.until).getTime();
    decisions = decisions.filter(
      (d) => d.createdAt && new Date(d.createdAt).getTime() <= until,
    );
  }

  if (filter?.entityId) {
    decisions = decisions.filter((d) =>
      d.relatedEntities.includes(filter.entityId!),
    );
  }

  // Sort by createdAt descending (newest first)
  decisions.sort((a, b) => {
    if (!a.createdAt || !b.createdAt) return 0;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });

  if (filter?.limit && filter.limit > 0) {
    decisions = decisions.slice(0, filter.limit);
  }

  return decisions;
}

/**
 * Get all decisions that affected a given entity (the decision chain).
 */
export function getDecisionChain(
  ctx: EngineContext,
  entityId: string,
): Decision[] {
  // Find all decision entities linked to this entity
  const allLinks = ctx.store.getLinksByAttribute('relatedTo');
  const decisionEids = new Set(
    allLinks
      .filter((l) => l.e2 === entityId)
      .map((l) => l.e1)
      .filter((e) => e.startsWith('decision:')),
  );

  const decisions = Array.from(decisionEids).map((eid) =>
    buildDecision(ctx, eid),
  );

  // Sort chronologically
  decisions.sort((a, b) => {
    if (!a.createdAt || !b.createdAt) return 0;
    return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  });

  return decisions;
}

/**
 * Get a single decision by ID.
 */
export function getDecision(ctx: EngineContext, id: string): Decision | null {
  const eid = decisionEntityId(id);
  const typeFact = ctx.store
    .getFactsByEntity(eid)
    .find((f) => f.a === 'type' && f.v === 'Decision');
  if (!typeFact) return null;
  return buildDecision(ctx, eid);
}
