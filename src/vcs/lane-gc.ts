/**
 * trellis lane gc — lane lifecycle sweep (TRL-407).
 *
 * Pure classification ({@link classifyLane}) + engine-backed sweep
 * ({@link gcLanes}). No CLI/IO coupling in the classifier — unit-testable.
 */

import type { TrellisVcsEngine } from '../engine.js';
import type { IssueInfo } from './issue.js';
import type { LaneMeta } from './lane.js';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

export type LaneGcDisposition =
  | 'promote'
  | 'drop'
  | 'garden'
  | 'leave';

export interface LaneGcRow {
  laneId: string;
  boundIssue?: string;
  opCount: number;
  disposition: LaneGcDisposition;
  reason: string;
  action: 'none' | 'promoted' | 'dropped' | 'gardened';
}

export interface LaneGcOptions {
  /** Execute dispositions (dry-run is the default). */
  apply?: boolean;
  /** Allow destructive drop of lanes that carry ops. */
  force?: boolean;
  /** Restrict the sweep to one session (session-end hook path). */
  sessionId?: string;
  /**
   * Session-end hook semantics: lanes bound to the swept session are treated
   * as stale immediately (no 24h wait — the session is over), and lanes with
   * ops are NEVER auto-promoted (session-end is checkpoint-only per the
   * TUI fork-cycle decision #2). Empty lanes garden, op-carrying lanes leave.
   */
  sessionEnd?: boolean;
  /** Clock injection for tests. */
  now?: number;
}

export interface GcLaneInput {
  lane: LaneMeta;
  issue: IssueInfo | null;
  opCount: number;
  now?: number;
  /** Session-end hook: bypass staleness cutoff, suppress auto-promote. */
  sessionEnd?: boolean;
}

/**
 * Stale cutoff: lease expired OR older than 24h. Mirrors `isStaleLane` in the
 * lane CLI (lane.ts).
 */
export function isLaneStale(lane: LaneMeta, now: number): boolean {
  if (lane.status !== 'active') return false;
  if (lane.leaseExpiresAt) {
    return now > new Date(lane.leaseExpiresAt).getTime();
  }
  const ageMs = now - new Date(lane.createdAt).getTime();
  return ageMs > 24 * 60 * 60 * 1000;
}

/**
 * Classify one lane into a disposition. Pure — no engine/IO side effects.
 *
 * 1. **promote** — active, bound issue `closed`, lane has ops.
 * 2. **drop** — active, bound issue `closed` with 0 ops, OR bound issue
 *    abandoned (`cancelled`/`backlog`) and lane stale.
 * 3. **garden** — active, no bound issue, 0 ops, stale.
 * 4. **leave** — everything else (retained).
 *
 * Dirty-guard is enforced by {@link gcLanes} (drop of a lane with ops requires
 * `force`); the classifier reports the ideal disposition and reason.
 */
export function classifyLane(input: GcLaneInput): LaneGcRow {
  const { lane, issue, opCount } = input;
  const now = input.now ?? Date.now();
  const boundIssue = lane.issueId ?? issue?.displayId ?? issue?.id;

  if (lane.status !== 'active') {
    return {
      laneId: lane.id,
      boundIssue,
      opCount,
      disposition: 'leave',
      reason: `lane is ${lane.status}`,
      action: 'none',
    };
  }

  // Session-end hook: the session is over, so its lanes are stale by
  // definition — no 24h wait before they become sweepable.
  const stale = input.sessionEnd || isLaneStale(lane, now);

  if (boundIssue && issue) {
    if (issue.status === 'closed') {
      if (opCount > 0) {
        // Never auto-promote on session end — promote is explicit + AC-gated.
        if (input.sessionEnd) {
          return {
            laneId: lane.id,
            boundIssue,
            opCount,
            disposition: 'leave',
            reason:
              'bound issue closed with ops — session-end never auto-promotes',
            action: 'none',
          };
        }
        return {
          laneId: lane.id,
          boundIssue,
          opCount,
          disposition: 'promote',
          reason: 'bound issue closed with ops',
          action: 'none',
        };
      }
      return {
        laneId: lane.id,
        boundIssue,
        opCount,
        disposition: 'drop',
        reason: 'bound issue closed, no ops',
        action: 'none',
      };
    }
    if (
      (issue.status === 'cancelled' || issue.status === 'backlog') &&
      stale
    ) {
      return {
        laneId: lane.id,
        boundIssue,
        opCount,
        disposition: 'drop',
        reason: `bound issue ${issue.status}, lane stale`,
        action: 'none',
      };
    }
    return {
      laneId: lane.id,
      boundIssue,
      opCount,
      disposition: 'leave',
      reason: `bound issue ${issue.status ?? 'unknown'}`,
      action: 'none',
    };
  }

  if (!boundIssue && opCount === 0 && stale) {
    return {
      laneId: lane.id,
      boundIssue,
      opCount,
      disposition: 'garden',
      reason: 'no bound issue, no ops, stale',
      action: 'none',
    };
  }

  return {
    laneId: lane.id,
    boundIssue,
    opCount,
    disposition: 'leave',
    reason: !boundIssue && opCount > 0 ? 'no bound issue, has ops' : 'no bound issue',
    action: 'none',
  };
}

/**
 * Uncommitted entries in a lane worktree, or null when the probe fails.
 * Porcelain `-z` avoids quoting; rename/copy entries emit a second path that
 * we also compare (the source side of a move is a change too).
 */
function gitStatusPaths(worktreePath: string): string[] | null {
  try {
    const out = execFileSync('git', ['-C', worktreePath, 'status', '--porcelain', '-z'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const paths: string[] = [];
    for (const token of out.split('\0')) {
      if (!token) continue;
      const prefixed = /^[ MADRCU?!]{2} (.*)$/s.exec(token);
      paths.push(prefixed ? prefixed[1] : token);
    }
    return paths;
  } catch {
    return null;
  }
}

function sameEntry(a: string, b: string): boolean {
  let sa;
  let sb;
  try {
    sa = lstatSync(a);
    sb = lstatSync(b);
  } catch {
    return false;
  }
  if (sa.isSymbolicLink() || sb.isSymbolicLink()) {
    if (!sa.isSymbolicLink() || !sb.isSymbolicLink()) return false;
    try {
      return readlinkSync(a) === readlinkSync(b);
    } catch {
      return false;
    }
  }
  if (sa.isDirectory() || sb.isDirectory()) return sa.isDirectory() && sb.isDirectory();
  if (!sa.isFile() || !sb.isFile()) return false;
  if (sa.size !== sb.size) return false;
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

/**
 * True when a lane worktree holds bytes the main checkout does not have.
 *
 * A lane is provisioned by reflink-copying the whole workspace, so it inherits
 * the main checkout's uncommitted files at clone time. Plain `git status` is
 * therefore always dirty and proves nothing. Compare each dirty entry with the
 * same path in the root: identical bytes mean inherited (safe to reclaim),
 * different or lane-only bytes mean unique work (keep it). An untracked
 * directory is treated as unique rather than walking a possible node_modules.
 * A failed probe counts as dirty so it can never enable a destructive sweep.
 */
function hasUniqueWorktreeBytes(rootPath: string, worktreePath: string): boolean {
  if (!existsSync(worktreePath)) return false;
  const paths = gitStatusPaths(worktreePath);
  if (paths === null) return true;
  for (const rel of paths) {
    if (rel.endsWith('/')) return true;
    const lanePath = join(worktreePath, rel);
    const rootEntry = join(rootPath, rel);
    const laneExists = existsSync(lanePath);
    const rootExists = existsSync(rootEntry);
    if (!laneExists && !rootExists) continue;
    if (!laneExists || !rootExists) return true;
    if (!sameEntry(lanePath, rootEntry)) return true;
  }
  return false;
}

/**
 * Sweep lanes. Default is dry-run: classify everything, mutate nothing.
 * With `apply`, executes dispositions (promote via engine promote path, drop
 * and garden via dropLane — which archives the journal and prunes the
 * worktree).
 *
 * Dirty-guard: a lane whose disposition is destructive is never dropped with
 * ops unless `force` is set — it degrades to `leave`. A worktree holding bytes
 * the main checkout does not have degrades the same way, even with zero ops.
 */
export async function gcLanes(
  engine: TrellisVcsEngine,
  opts: LaneGcOptions = {},
): Promise<LaneGcRow[]> {
  const now = opts.now ?? Date.now();
  const rows: LaneGcRow[] = [];

  for (const lane of engine.listLanes()) {
    if (opts.sessionId && lane.sessionId !== opts.sessionId) continue;

    const issue = lane.issueId ? engine.getIssue(lane.issueId) : null;
    const opCount = engine.getLaneOpCount(lane.id);
    const row = classifyLane({ lane, issue, opCount, now, sessionEnd: opts.sessionEnd });

    const destructive =
      row.disposition === 'drop' || row.disposition === 'garden';
    if (destructive && opCount > 0 && !opts.force) {
      rows.push({
        ...row,
        disposition: 'leave',
        reason: `${row.reason} — dirty (${opCount} ops), needs --force`,
      });
      continue;
    }
    if (
      destructive &&
      lane.worktreePath &&
      hasUniqueWorktreeBytes(engine.getRootPath(), lane.worktreePath) &&
      !opts.force
    ) {
      rows.push({
        ...row,
        disposition: 'leave',
        reason: `${row.reason} — worktree has changes not in the main checkout, needs --force`,
      });
      continue;
    }

    if (!opts.apply || row.disposition === 'leave') {
      rows.push(row);
      continue;
    }

    try {
      switch (row.disposition) {
        case 'promote':
          await engine.promoteLane(lane.id, { milestone: true });
          rows.push({ ...row, action: 'promoted' });
          break;
        case 'drop':
          await engine.dropLane(lane.id);
          rows.push({ ...row, action: 'dropped' });
          break;
        case 'garden':
          await engine.dropLane(lane.id);
          rows.push({ ...row, action: 'gardened' });
          break;
        default:
          rows.push(row);
      }
      await engine.recordLaneGc([
        { laneId: lane.id, disposition: row.disposition, reason: row.reason },
      ]);
    } catch (err: unknown) {
      rows.push({
        ...row,
        disposition: 'leave',
        reason: `error: ${(err as Error).message}`,
      });
    }
  }

  return rows;
}
