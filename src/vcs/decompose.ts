/**
 * VCS Op Decomposition
 *
 * Converts high-level VcsOps into primitive EAV store operations
 * (addFacts, addLinks, deleteFacts, deleteLinks).
 */

import type { Fact, Link } from '../core/store/eav-store.js';
import type { VcsOp } from './types.js';
import { writerPrincipal, branchHeadEntity, branchEntityId } from './types.js';
import {
  grantAttribute,
  isOneAttribute,
  type KernelAttribute,
} from './attributes.js';

/**
 * Owner principal encoded in a zoneId (`turtle://<ownerDid>/zone/<uuid>`).
 * Local to keep `decompose` free of an identity-module import cycle.
 */
function zoneOwnerPrincipal(zoneId: string): string | null {
  const m = /^turtle:\/\/(.+?)\/zone\/.+$/.exec(zoneId);
  return m ? `identity:${m[1]}` : null;
}
import {
  dirEntityIdFromPayload,
  fileEntityIdFromPayload,
} from './file-entity.js';
import {
  issueEntityId,
  criterionEntityId,
  decisionEntityId,
  laneEntityId,
} from './types.js';
/**
 * Parent directory of a repo-relative path.
 *
 * Local rather than Node's `path.dirname` on purpose: `decompose` must bundle
 * for a browser peer, and importing `path` for one pure string operation made
 * that impossible. Repo paths are always POSIX-style and relative, which is the
 * only case this needs to handle — `path.dirname`'s Windows/UNC/absolute rules
 * never applied here.
 */
function dirname(p: string): string {
  const i = p.lastIndexOf('/');
  return i <= 0 ? '.' : p.slice(0, i);
}

/**
 * A fact a kernel case asserts or retracts. Its attribute must be declared in
 * `attributes.ts`, so an undeclared kernel attribute fails the typecheck
 * (ADR 0071 decision 1, point 4). Generic store writes widen to `Fact`.
 */
export type KernelFact = Omit<Fact, 'a'> & { a: KernelAttribute };

export interface DecomposedOp {
  addFacts: KernelFact[];
  addLinks: Link[];
  deleteFacts: KernelFact[];
  deleteLinks: Link[];
  /**
   * Entity tombstones (ADR 0071 decision 6, TRL-525). Every fact of each
   * entity is removed before the op's other deletes and adds, including
   * attributes the deleting op never names. Links are not touched: the op
   * deletes the links it means explicitly.
   */
  deleteEntities: string[];
  /**
   * Single-valued attributes this op sets (ADR 0071 decision 1): every value
   * the entity holds for them is removed before the adds. Without it, setting
   * a field back to a value the store still holds is a no-op that keeps its old
   * position, and readers that take the last fact see the other value (#39).
   * The op doesn't name the old value, so a stale writer can't miss it.
   */
  clearAttributes: Array<{ e: string; a: string }>;
}

/** The store surface `applyDecomposed` needs; structural to avoid an import cycle. */
export interface DecomposedOpTarget {
  getFactsByEntity(entity: string): Fact[];
  deleteFacts(facts: Fact[]): void;
  deleteLinks(links: Link[]): void;
  addFacts(facts: Fact[]): void;
  addLinks(links: Link[]): void;
}

/**
 * Apply one decomposed op to a store: entity tombstones, then cleared
 * attributes, then fact and link deletes, then adds. The single apply path for every replay and live write,
 * so a projection change lands everywhere at once.
 */
export function applyDecomposed(store: DecomposedOpTarget, d: DecomposedOp): void {
  for (const e of d.deleteEntities) {
    const facts = store.getFactsByEntity(e);
    if (facts.length > 0) store.deleteFacts(facts);
  }
  for (const { e, a } of d.clearAttributes) {
    const facts = store.getFactsByEntity(e).filter((f) => f.a === a);
    if (facts.length > 0) store.deleteFacts(facts);
  }
  if (d.deleteFacts.length > 0) store.deleteFacts(d.deleteFacts);
  if (d.deleteLinks.length > 0) store.deleteLinks(d.deleteLinks);
  if (d.addFacts.length > 0) store.addFacts(d.addFacts);
  if (d.addLinks.length > 0) store.addLinks(d.addLinks);
}

function pickFacts(input: unknown): Fact[] {
  if (!Array.isArray(input)) return [];
  return input.filter((item): item is Fact => {
    const fact = item as Partial<Fact>;
    return (
      typeof fact.e === 'string' &&
      typeof fact.a === 'string' &&
      (typeof fact.v === 'string' ||
        typeof fact.v === 'number' ||
        typeof fact.v === 'boolean')
    );
  });
}

function pickLinks(input: unknown): Link[] {
  if (!Array.isArray(input)) return [];
  return input.filter((item): item is Link => {
    const link = item as Partial<Link>;
    return (
      typeof link.e1 === 'string' &&
      typeof link.a === 'string' &&
      typeof link.e2 === 'string'
    );
  });
}

/** Op kinds that carry attributes Trellis doesn't own (generic store API). */
const GENERIC_STORE_KINDS: ReadonlySet<string> = new Set([
  'vcs:storeAssert',
  'vcs:storeRetract',
  'vcs:storeLink',
  'vcs:storeUnlink',
]);

/**
 * Apply the declared cardinality once, at the end of `decompose` (ADR 0071
 * decision 1, point 2). For every `one` attribute an op asserts, clear whatever
 * the entity held and keep only the op's last asserted value. `many`
 * attributes are untouched. Nothing here reads the store.
 */
function applyDeclaredCardinality(result: DecomposedOp): void {
  const last = new Map<string, KernelFact>();
  for (const f of result.addFacts) {
    if (!isOneAttribute(f.a)) continue;
    last.set(`${f.e}\u0000${f.a}`, f);
  }
  if (last.size === 0) return;
  const keep = new Set(last.values());
  result.addFacts = result.addFacts.filter(
    (f) => !isOneAttribute(f.a) || keep.has(f),
  );
  for (const f of last.values()) {
    result.clearAttributes.push({ e: f.e, a: f.a });
  }
}

function claimRetractionFacts(
  entityId: string,
  vcs: NonNullable<VcsOp['vcs']>,
): KernelFact[] {
  const facts: KernelFact[] = [];
  if (vcs.claimedLaneId) {
    facts.push({ e: entityId, a: 'claimedLaneId', v: vcs.claimedLaneId });
  }
  if (vcs.claimedSessionId) {
    facts.push({
      e: entityId,
      a: 'claimedSessionId',
      v: vcs.claimedSessionId,
    });
  }
  if (vcs.claimedAt) {
    facts.push({ e: entityId, a: 'claimedAt', v: vcs.claimedAt });
  }
  return facts;
}

/**
 * Decomposes a VcsOp into primitive store operations.
 */
export function decompose(op: VcsOp): DecomposedOp {
  const result: DecomposedOp = {
    addFacts: [],
    addLinks: [],
    deleteFacts: [],
    deleteLinks: [],
    deleteEntities: [],
    clearAttributes: [],
  };

  const vcs = op.vcs;
  if (!vcs) return result;

  switch (op.kind) {
    case 'vcs:fileAdd': {
      if (!vcs.filePath) break;
      const eid = fileEntityIdFromPayload(vcs, vcs.filePath);
      const dir = dirname(vcs.filePath);
      const did = dirEntityIdFromPayload(vcs, dir === '.' ? '' : dir);

      result.addFacts.push(
        { e: eid, a: 'type', v: 'FileNode' },
        { e: eid, a: 'path', v: vcs.filePath },
      );
      // Replace, not add: a file already in the log is re-added on catch-up.
      if (vcs.contentHash) {
        result.addFacts.push({ e: eid, a: 'contentHash', v: vcs.contentHash });
      }
      if (vcs.size !== undefined) {
        result.addFacts.push({ e: eid, a: 'size', v: vcs.size });
      }
      if (vcs.language) {
        result.addFacts.push({ e: eid, a: 'language', v: vcs.language });
      }
      result.addFacts.push({ e: eid, a: 'lastModified', v: op.timestamp });

      // Ensure directory entity exists
      result.addFacts.push(
        { e: did, a: 'type', v: 'DirectoryNode' },
        { e: did, a: 'path', v: dir === '.' ? '' : dir },
      );
      result.addLinks.push({ e1: did, a: 'contains', e2: eid });
      break;
    }

    case 'vcs:fileModify': {
      if (!vcs.filePath) break;
      const eid = fileEntityIdFromPayload(vcs, vcs.filePath);

      // `oldContentHash` stays on the op as its record of what the writer saw;
      // the declared cardinality of `contentHash` clears the previous value.
      if (vcs.contentHash) {
        result.addFacts.push({ e: eid, a: 'contentHash', v: vcs.contentHash });
      }
      if (vcs.size !== undefined) {
        result.addFacts.push({ e: eid, a: 'size', v: vcs.size });
      }
      result.addFacts.push({ e: eid, a: 'lastModified', v: op.timestamp });
      break;
    }

    case 'vcs:fileDelete': {
      if (!vcs.filePath) break;
      const eid = fileEntityIdFromPayload(vcs, vcs.filePath);
      const dir = dirname(vcs.filePath);
      const did = dirEntityIdFromPayload(vcs, dir === '.' ? '' : dir);

      // Remove the whole file entity (TRL-525). Retracting named attributes
      // leaked every attribute added later: size, lastModified and language
      // were never retracted, so deleted files stayed live without a type.
      // The named retracts stay so older readers of these deltas see them.
      result.deleteEntities.push(eid);
      result.deleteFacts.push(
        { e: eid, a: 'type', v: 'FileNode' },
        { e: eid, a: 'path', v: vcs.filePath },
      );
      if (vcs.contentHash) {
        result.deleteFacts.push({
          e: eid,
          a: 'contentHash',
          v: vcs.contentHash,
        });
      }
      result.deleteLinks.push({ e1: did, a: 'contains', e2: eid });
      break;
    }

    case 'vcs:fileRename': {
      if (!vcs.filePath || !vcs.oldFilePath) break;
      const eid = fileEntityIdFromPayload(vcs, vcs.oldFilePath);
      const oldDir = dirname(vcs.oldFilePath);
      const newDir = dirname(vcs.filePath);
      const oldDid = dirEntityIdFromPayload(
        vcs,
        oldDir === '.' ? '' : oldDir,
        'oldDirEntityId',
      );
      const newDid = dirEntityIdFromPayload(
        vcs,
        newDir === '.' ? '' : newDir,
        'newDirEntityId',
      );

      // Update path fact (`path` is declared one, so the old value clears)
      result.addFacts.push({ e: eid, a: 'path', v: vcs.filePath });
      result.addFacts.push({ e: eid, a: 'lastModified', v: op.timestamp });

      // Update directory links
      result.deleteLinks.push({ e1: oldDid, a: 'contains', e2: eid });

      // Ensure new directory exists
      result.addFacts.push(
        { e: newDid, a: 'type', v: 'DirectoryNode' },
        { e: newDid, a: 'path', v: newDir === '.' ? '' : newDir },
      );
      result.addLinks.push({ e1: newDid, a: 'contains', e2: eid });
      break;
    }

    case 'vcs:branchCreate': {
      if (!vcs.branchName) break;
      const bid = `branch:${vcs.branchName}`;
      result.addFacts.push(
        { e: bid, a: 'type', v: 'Branch' },
        { e: bid, a: 'name', v: vcs.branchName },
        { e: bid, a: 'createdAt', v: op.timestamp },
        { e: bid, a: 'createdBy', v: op.agentId },
      );
      if (vcs.targetOpHash) {
        result.addFacts.push({ e: bid, a: 'headOpHash', v: vcs.targetOpHash });
      }
      if (vcs.baseBranch) {
        result.addLinks.push({
          e1: bid,
          a: 'forkedFrom',
          e2: `branch:${vcs.baseBranch}`,
        });
      }
      break;
    }

    case 'vcs:branchDelete': {
      if (!vcs.branchName) break;
      const bid = `branch:${vcs.branchName}`;
      result.deleteFacts.push(
        { e: bid, a: 'type', v: 'Branch' },
        { e: bid, a: 'name', v: vcs.branchName },
      );
      break;
    }

    case 'vcs:branchAdvance': {
      if (!vcs.branchName || !vcs.targetOpHash) break;
      // ADR 0022 §4: the head pointer lives on a per-writer ref entity so two
      // writers advancing the same personal branch never share a mutable
      // pointer. `integration` and the default branch collapse to the shared
      // `branch:NAME` entity, where `vcs:branchAdvance` is retained as the
      // single-owner audit trail.
      const wid = writerPrincipal(op);
      const bid = branchHeadEntity(vcs.branchName, wid);
      result.addFacts.push({ e: bid, a: 'headOpHash', v: vcs.targetOpHash });
      break;
    }

    case 'vcs:milestoneCreate': {
      if (!vcs.milestoneId) break;
      const mid = vcs.milestoneId;
      result.addFacts.push(
        { e: mid, a: 'type', v: 'Milestone' },
        { e: mid, a: 'createdAt', v: op.timestamp },
        { e: mid, a: 'createdBy', v: op.agentId },
      );
      if (vcs.message) {
        result.addFacts.push({ e: mid, a: 'message', v: vcs.message });
      }
      if (vcs.fromOpHash) {
        result.addFacts.push({ e: mid, a: 'fromOpHash', v: vcs.fromOpHash });
      }
      if (vcs.toOpHash) {
        result.addFacts.push({ e: mid, a: 'toOpHash', v: vcs.toOpHash });
      }
      break;
    }

    case 'vcs:checkpointCreate': {
      const cid = `checkpoint:${op.hash}`;
      result.addFacts.push(
        { e: cid, a: 'type', v: 'Checkpoint' },
        { e: cid, a: 'createdAt', v: op.timestamp },
        { e: cid, a: 'atOpHash', v: op.hash },
      );
      if (vcs.trigger) {
        result.addFacts.push({ e: cid, a: 'trigger', v: vcs.trigger });
      }
      break;
    }

    // ----- Issue tracking -----

    case 'vcs:issueCreate': {
      if (!vcs.issueId) break;
      const eid = issueEntityId(vcs.issueId);
      result.addFacts.push(
        { e: eid, a: 'type', v: 'Issue' },
        // ADR 0026: `type` is the ENTITY type (Issue); `issueType` is what kind
        // of issue it is (epic/issue/spike/msg). Absent ⇒ 'issue'.
        { e: eid, a: 'issueType', v: vcs.issueType ?? 'issue' },
        { e: eid, a: 'status', v: vcs.issueStatus ?? 'backlog' },
        { e: eid, a: 'createdAt', v: op.timestamp },
        { e: eid, a: 'createdBy', v: op.agentId },
      );
      if (vcs.issueTitle) {
        result.addFacts.push({ e: eid, a: 'title', v: vcs.issueTitle });
      }
      if (vcs.issueDescription) {
        result.addFacts.push({
          e: eid,
          a: 'description',
          v: vcs.issueDescription,
        });
      }
      if (vcs.issuePriority) {
        result.addFacts.push({ e: eid, a: 'priority', v: vcs.issuePriority });
      }
      if (vcs.issueLabels && vcs.issueLabels.length > 0) {
        result.addFacts.push({
          e: eid,
          a: 'labels',
          v: vcs.issueLabels.join(','),
        });
      }
      if (vcs.issueAssignee) {
        result.addFacts.push({ e: eid, a: 'assignee', v: vcs.issueAssignee });
      }
      if (vcs.parentIssueId) {
        result.addLinks.push({
          e1: eid,
          a: 'childOf',
          e2: issueEntityId(vcs.parentIssueId),
        });
      }
      break;
    }

    case 'vcs:issueUpdate': {
      if (!vcs.issueId) break;
      const eid = issueEntityId(vcs.issueId);
      if (vcs.issueType) {
        result.addFacts.push({ e: eid, a: 'issueType', v: vcs.issueType });
      }
      if (vcs.issueStatus) {
        result.addFacts.push({ e: eid, a: 'status', v: vcs.issueStatus });
      }
      if (vcs.issuePriority) {
        result.addFacts.push({ e: eid, a: 'priority', v: vcs.issuePriority });
      }
      if (vcs.issueLabels) {
        result.addFacts.push({
          e: eid,
          a: 'labels',
          v: vcs.issueLabels.join(','),
        });
      }
      if (vcs.issueTitle) {
        result.addFacts.push({ e: eid, a: 'title', v: vcs.issueTitle });
      }
      if (vcs.issueAssignee) {
        result.addFacts.push({ e: eid, a: 'assignee', v: vcs.issueAssignee });
      }
      if (vcs.issueDescription !== undefined) {
        result.addFacts.push({
          e: eid,
          a: 'description',
          v: vcs.issueDescription,
        });
      }
      if (vcs.oldParentIssueId) {
        result.deleteLinks.push({
          e1: eid,
          a: 'childOf',
          e2: issueEntityId(vcs.oldParentIssueId),
        });
      }
      if (vcs.parentIssueId) {
        result.addLinks.push({
          e1: eid,
          a: 'childOf',
          e2: issueEntityId(vcs.parentIssueId),
        });
      }
      break;
    }

    case 'vcs:issueStart': {
      if (!vcs.issueId) break;
      const eid = issueEntityId(vcs.issueId);
      result.addFacts.push(
        { e: eid, a: 'status', v: 'in_progress' },
        { e: eid, a: 'startedAt', v: op.timestamp },
      );
      if (vcs.issueAssignee) {
        result.addFacts.push({ e: eid, a: 'assignee', v: vcs.issueAssignee });
      }
      if (vcs.branchName) {
        result.addLinks.push({
          e1: eid,
          a: 'trackedOn',
          e2: `branch:${vcs.branchName}`,
        });
      }
      break;
    }

    case 'vcs:issuePause': {
      if (!vcs.issueId) break;
      const eid = issueEntityId(vcs.issueId);
      result.addFacts.push(
        { e: eid, a: 'status', v: 'paused' },
        { e: eid, a: 'pausedAt', v: op.timestamp },
      );
      if (vcs.pauseNote) {
        result.addFacts.push({ e: eid, a: 'pauseNote', v: vcs.pauseNote });
      }
      result.deleteFacts.push(...claimRetractionFacts(eid, vcs));
      break;
    }

    case 'vcs:issueResume': {
      if (!vcs.issueId) break;
      const eid = issueEntityId(vcs.issueId);
      result.addFacts.push(
        { e: eid, a: 'status', v: 'in_progress' },
        { e: eid, a: 'resumedAt', v: op.timestamp },
        { e: eid, a: 'pauseNote', v: '' },
      );
      break;
    }

    case 'vcs:issueClose': {
      if (!vcs.issueId) break;
      const eid = issueEntityId(vcs.issueId);
      result.addFacts.push(
        { e: eid, a: 'status', v: 'closed' },
        { e: eid, a: 'closedAt', v: op.timestamp },
      );
      result.deleteFacts.push(...claimRetractionFacts(eid, vcs));
      break;
    }

    case 'vcs:issueClaim': {
      if (!vcs.issueId || !vcs.claimedLaneId) break;
      const eid = issueEntityId(vcs.issueId);
      result.addFacts.push(
        { e: eid, a: 'claimedLaneId', v: vcs.claimedLaneId },
        { e: eid, a: 'claimedAt', v: op.timestamp },
      );
      if (vcs.claimedSessionId) {
        result.addFacts.push({
          e: eid,
          a: 'claimedSessionId',
          v: vcs.claimedSessionId,
        });
      }
      break;
    }

    case 'vcs:issueClaimRelease': {
      if (!vcs.issueId) break;
      const eid = issueEntityId(vcs.issueId);
      result.deleteFacts.push(...claimRetractionFacts(eid, vcs));
      break;
    }

    case 'vcs:issueReopen': {
      if (!vcs.issueId) break;
      const eid = issueEntityId(vcs.issueId);
      result.addFacts.push({ e: eid, a: 'status', v: 'queue' });
      break;
    }

    case 'vcs:criterionAdd': {
      if (!vcs.criterionId || !vcs.issueId) break;
      const ceid = vcs.criterionId;
      result.addFacts.push(
        { e: ceid, a: 'type', v: 'Criterion' },
        { e: ceid, a: 'status', v: 'pending' },
        { e: ceid, a: 'createdAt', v: op.timestamp },
      );
      if (vcs.criterionDescription) {
        result.addFacts.push({
          e: ceid,
          a: 'description',
          v: vcs.criterionDescription,
        });
      }
      if (vcs.criterionCommand) {
        result.addFacts.push({
          e: ceid,
          a: 'command',
          v: vcs.criterionCommand,
        });
      }
      if (vcs.criterionSuite) {
        result.addFacts.push({
          e: ceid,
          a: 'suite',
          v: vcs.criterionSuite,
        });
      }
      result.addLinks.push({
        e1: ceid,
        a: 'criterionOf',
        e2: issueEntityId(vcs.issueId),
      });
      break;
    }

    case 'vcs:criterionUpdate': {
      if (!vcs.criterionId) break;
      const ceid = vcs.criterionId;
      if (vcs.criterionStatus) {
        result.addFacts.push({ e: ceid, a: 'status', v: vcs.criterionStatus });
      }
      // An empty string is a run that printed nothing, not a missing output.
      if (vcs.criterionOutput !== undefined) {
        result.addFacts.push({
          e: ceid,
          a: 'lastOutput',
          v: vcs.criterionOutput,
        });
      }
      result.addFacts.push({ e: ceid, a: 'lastRunAt', v: op.timestamp });
      break;
    }

    case 'vcs:criterionRemove': {
      if (!vcs.criterionId) break;
      // Retraction is a tombstone, not an erasure. The criterion entity stays
      // in the store so its id is never reused — addCriterion mints
      // `ac-${count+1}` over ALL criteria, so deleting the entity would let a
      // later add collide with a surviving one (remove ac-2 of 3, next add
      // mints ac-3). Projections filter on `retracted` instead.
      result.addFacts.push({ e: vcs.criterionId, a: 'retracted', v: true });
      break;
    }

    case 'vcs:testRun': {
      if (!vcs.testRunId) break;
      const rid = vcs.testRunId;
      result.addFacts.push(
        { e: rid, a: 'type', v: 'TestRun' },
        { e: rid, a: 'createdAt', v: op.timestamp },
        { e: rid, a: 'createdBy', v: op.agentId },
      );
      if (vcs.testRunStatus) {
        result.addFacts.push({ e: rid, a: 'status', v: vcs.testRunStatus });
      }
      if (vcs.testRunSuite) {
        result.addFacts.push({ e: rid, a: 'suite', v: vcs.testRunSuite });
      }
      if (vcs.testRunCommand) {
        result.addFacts.push({ e: rid, a: 'command', v: vcs.testRunCommand });
      }
      if (vcs.testRunOutput) {
        result.addFacts.push({ e: rid, a: 'lastOutput', v: vcs.testRunOutput });
      }
      if (vcs.testRunExitCode !== undefined) {
        result.addFacts.push({
          e: rid,
          a: 'exitCode',
          v: vcs.testRunExitCode,
        });
      }
      if (vcs.testRunDurationMs !== undefined) {
        result.addFacts.push({
          e: rid,
          a: 'durationMs',
          v: vcs.testRunDurationMs,
        });
      }
      if (vcs.testRunTrigger) {
        result.addFacts.push({ e: rid, a: 'trigger', v: vcs.testRunTrigger });
      }
      if (vcs.laneId) {
        result.addFacts.push({ e: rid, a: 'laneId', v: vcs.laneId });
      }
      if (vcs.issueId) {
        result.addLinks.push({
          e1: rid,
          a: 'testRunOf',
          e2: issueEntityId(vcs.issueId),
        });
      }
      break;
    }

    // ----- Issue blocking -----

    case 'vcs:issueBlock': {
      if (!vcs.issueId || !vcs.blockedByIssueId) break;
      const eid = issueEntityId(vcs.issueId);
      const blockerEid = issueEntityId(vcs.blockedByIssueId);
      result.addLinks.push({ e1: eid, a: 'blockedBy', e2: blockerEid });
      break;
    }

    case 'vcs:issueUnblock': {
      if (!vcs.issueId || !vcs.blockedByIssueId) break;
      const eid = issueEntityId(vcs.issueId);
      const blockerEid = issueEntityId(vcs.blockedByIssueId);
      result.deleteLinks.push({ e1: eid, a: 'blockedBy', e2: blockerEid });
      break;
    }

    // ----- Decision traces -----

    case 'vcs:decisionRecord': {
      if (!vcs.decisionId) break;
      const did = decisionEntityId(vcs.decisionId);
      result.addFacts.push(
        { e: did, a: 'type', v: 'Decision' },
        { e: did, a: 'createdAt', v: op.timestamp },
        { e: did, a: 'createdBy', v: op.agentId },
      );
      if (vcs.decisionToolName) {
        result.addFacts.push({
          e: did,
          a: 'toolName',
          v: vcs.decisionToolName,
        });
      }
      if (vcs.decisionToolInput) {
        result.addFacts.push({
          e: did,
          a: 'toolInput',
          v: vcs.decisionToolInput,
        });
      }
      if (vcs.decisionToolOutput) {
        result.addFacts.push({
          e: did,
          a: 'outputSummary',
          v: vcs.decisionToolOutput,
        });
      }
      if (vcs.decisionOk !== undefined) {
        result.addFacts.push({ e: did, a: 'ok', v: vcs.decisionOk });
      }
      if (vcs.decisionErrorKind) {
        result.addFacts.push({
          e: did,
          a: 'errorKind',
          v: vcs.decisionErrorKind,
        });
      }
      if (vcs.decisionDurationMs !== undefined) {
        result.addFacts.push({
          e: did,
          a: 'durationMs',
          v: vcs.decisionDurationMs,
        });
      }
      if (vcs.decisionResultBytes !== undefined) {
        result.addFacts.push({
          e: did,
          a: 'resultBytes',
          v: vcs.decisionResultBytes,
        });
      }
      if (vcs.decisionResultRows !== undefined) {
        result.addFacts.push({
          e: did,
          a: 'resultRows',
          v: vcs.decisionResultRows,
        });
      }
      if (vcs.decisionSessionId) {
        result.addFacts.push({
          e: did,
          a: 'sessionId',
          v: vcs.decisionSessionId,
        });
      }
      if (vcs.decisionIssueId) {
        result.addFacts.push({
          e: did,
          a: 'issueId',
          v: vcs.decisionIssueId,
        });
      }
      if (vcs.decisionLaneId) {
        result.addFacts.push({
          e: did,
          a: 'laneId',
          v: vcs.decisionLaneId,
        });
      }
      if (vcs.decisionQueryShape) {
        result.addFacts.push({
          e: did,
          a: 'queryShape',
          v: vcs.decisionQueryShape,
        });
      }
      if (vcs.decisionContext) {
        result.addFacts.push({ e: did, a: 'context', v: vcs.decisionContext });
      }
      if (vcs.decisionRationale) {
        result.addFacts.push({
          e: did,
          a: 'rationale',
          v: vcs.decisionRationale,
        });
      }
      if (vcs.decisionAlternatives) {
        result.addFacts.push({
          e: did,
          a: 'alternatives',
          v: vcs.decisionAlternatives,
        });
      }
      break;
    }

    case 'vcs:chatMessage': {
      // Transcripts decompose into EAV entities (conversation + message) so
      // they are queryable and embeddable like any other graph content.
      // Entity ids are deterministic from op content so replay is idempotent.
      if (!vcs.chatSessionId) break;
      const conv = `conversation:${vcs.chatSessionId}`;
      const msg = `message:${op.hash}`;
      result.addFacts.push(
        { e: conv, a: 'type', v: 'Conversation' },
        { e: conv, a: 'createdAt', v: op.timestamp },
        { e: msg, a: 'type', v: 'ChatMessage' },
        { e: msg, a: 'role', v: vcs.chatRole ?? 'assistant' },
        { e: msg, a: 'text', v: vcs.chatText ?? '' },
        { e: msg, a: 'createdAt', v: op.timestamp },
        { e: msg, a: 'createdBy', v: op.agentId },
      );
      if (vcs.chatLaneId) {
        result.addFacts.push({ e: msg, a: 'laneId', v: vcs.chatLaneId });
      }
      if (vcs.chatToolName) {
        result.addFacts.push({ e: msg, a: 'toolName', v: vcs.chatToolName });
      }
      if (typeof vcs.chatTokens === 'number') {
        result.addFacts.push({ e: msg, a: 'tokens', v: vcs.chatTokens });
      }
      result.addLinks.push({ e1: conv, a: 'hasMessage', e2: msg });
      break;
    }

    case 'vcs:laneCreate': {
      if (!vcs.laneId) break;
      const lid = laneEntityId(vcs.laneId);
      result.addFacts.push(
        { e: lid, a: 'type', v: 'AgentLane' },
        { e: lid, a: 'status', v: 'active' },
        { e: lid, a: 'createdAt', v: op.timestamp },
        { e: lid, a: 'createdBy', v: op.agentId },
      );
      if (vcs.baseBranch) {
        result.addFacts.push({ e: lid, a: 'baseBranch', v: vcs.baseBranch });
      }
      if (vcs.baseOpHash) {
        result.addFacts.push({ e: lid, a: 'baseOpHash', v: vcs.baseOpHash });
      }
      if (vcs.targetBranch) {
        result.addFacts.push({ e: lid, a: 'targetBranch', v: vcs.targetBranch });
      }
      if (vcs.baseOpHash) {
        result.addFacts.push({ e: lid, a: 'headOpHash', v: vcs.baseOpHash });
      }
      if (vcs.issueId) {
        result.addFacts.push({ e: lid, a: 'issueId', v: vcs.issueId });
      }
      if (vcs.sessionId) {
        result.addFacts.push({ e: lid, a: 'sessionId', v: vcs.sessionId });
      }
      if (vcs.parentLaneId) {
        result.addFacts.push({ e: lid, a: 'parentLaneId', v: vcs.parentLaneId });
        result.addLinks.push({
          e1: lid,
          a: 'forkedFrom',
          e2: laneEntityId(vcs.parentLaneId),
        });
      }
      if (vcs.forkKind) {
        result.addFacts.push({ e: lid, a: 'forkKind', v: vcs.forkKind });
      }
      if (vcs.virtualBaseOpHash) {
        result.addFacts.push({
          e: lid,
          a: 'virtualBaseOpHash',
          v: vcs.virtualBaseOpHash,
        });
      }
      break;
    }

    case 'vcs:laneDrop': {
      if (!vcs.laneId) break;
      const lid = laneEntityId(vcs.laneId);
      if (vcs.laneStatus) {
        result.addFacts.push({ e: lid, a: 'status', v: vcs.laneStatus });
      }
      break;
    }

    case 'vcs:lanePromoteStart': {
      if (!vcs.laneId) break;
      const lid = laneEntityId(vcs.laneId);
      result.addFacts.push({ e: lid, a: 'status', v: 'promoting' });
      break;
    }

    case 'vcs:laneGc': {
      break;
    }

    case 'vcs:lanePromoteComplete': {
      if (!vcs.laneId) break;
      const lid = laneEntityId(vcs.laneId);
      result.addFacts.push({ e: lid, a: 'status', v: 'promoted' });
      if (vcs.targetBranch) {
        result.addFacts.push({ e: lid, a: 'promotedToBranch', v: vcs.targetBranch });
      }
      break;
    }

    case 'vcs:lanePromoteAbort': {
      if (!vcs.laneId) break;
      const lid = laneEntityId(vcs.laneId);
      result.addFacts.push({ e: lid, a: 'status', v: 'active' });
      break;
    }

    // ----- EAV store (CMS / knowledge graph) -----

    // -----------------------------------------------------------------------
    // Zone capability model (ADR 0022)
    // -----------------------------------------------------------------------

    case 'vcs:zoneDefine': {
      if (!vcs.zoneId) break;
      const e = `zone:${vcs.zoneId}`;
      const owner = zoneOwnerPrincipal(vcs.zoneId);
      if (!owner) break; // malformed zoneId ⇒ no authority ⇒ project nothing
      result.addFacts.push(
        { e, a: 'type', v: 'Zone' },
        { e, a: 'zoneId', v: vcs.zoneId },
        { e, a: 'alias', v: vcs.zoneAlias ?? '' },
        { e, a: 'defaultVisibility', v: vcs.zoneDefaultVisibility ?? 0 },
        // The zone owner is Owner from creation — authority is self-describing
        // in the id, so this is derived rather than asserted.
        { e, a: grantAttribute(owner), v: 3 /* CapabilityLevel.Owner */ },
      );
      if (vcs.zoneParent) {
        result.addFacts.push({ e, a: 'parentZone', v: vcs.zoneParent });
      }
      break;
    }

    case 'vcs:zoneRename': {
      if (!vcs.zoneId || vcs.zoneAlias === undefined) break;
      const e = `zone:${vcs.zoneId}`;
      // `alias` is declared one, so the clear handles the prior value without
      // naming it; `oldZoneAlias` stays on the op as the writer's record.
      result.addFacts.push({ e, a: 'alias', v: vcs.zoneAlias });
      break;
    }

    case 'vcs:grantSet': {
      if (!vcs.zoneId || !vcs.grantPrincipal || !vcs.grantLevel) break;
      const e = `zone:${vcs.zoneId}`;
      const a = grantAttribute(vcs.grantPrincipal);
      // `grant:<principal>` is declared one, so the clear replaces the prior
      // level. `None` is never persisted: it is the absence of the fact.
      result.addFacts.push({ e, a, v: vcs.grantLevel });
      break;
    }

    case 'vcs:grantRetract': {
      if (!vcs.zoneId || !vcs.grantPrincipal) break;
      const e = `zone:${vcs.zoneId}`;
      const a = grantAttribute(vcs.grantPrincipal);
      // Revocation removes the fact rather than writing None, so the principal
      // falls back to defaultVisibility. A retract asserts nothing, so it still
      // names every value the bounded domain (Reader|Member|Owner) can hold.
      for (const prior of [1, 2, 3]) {
        result.deleteFacts.push({ e, a, v: prior });
      }
      break;
    }

    case 'vcs:storeAssert': {
      // Generic store attributes are not kernel attributes; they bypass the
      // declared table (ADR 0071 decision 1, point 5).
      result.addFacts.push(...(pickFacts(vcs.facts) as KernelFact[]));
      break;
    }

    case 'vcs:storeRetract': {
      result.deleteFacts.push(...(pickFacts(vcs.facts) as KernelFact[]));
      break;
    }

    case 'vcs:storeLink': {
      result.addLinks.push(...pickLinks(vcs.links));
      break;
    }

    case 'vcs:storeUnlink': {
      result.deleteLinks.push(...pickLinks(vcs.links));
      break;
    }

    case 'vcs:gitSync': {
      // ADR 0038 — non-materializing annotation. The commit on disk is the
      // authority; the graph records where bytes went so the op-log can
      // answer "what did git look like at this op?" without owning bytes.
      if (vcs.gitBranch) {
        const bid = branchEntityId(vcs.gitBranch);
        result.addFacts.push(
          { e: bid, a: 'type', v: 'Branch' },
          { e: bid, a: 'name', v: vcs.gitBranch },
        );
        if (vcs.gitCommitHash) {
          result.addFacts.push({ e: bid, a: 'lastGitCommit', v: vcs.gitCommitHash });
        }
      }
      break;
    }

    case 'vcs:repoAttest': {
      // ADR 0032 §4 — owner-signed self-attestation that this ledger is
      // `{owner}/{name}`. Recorded as facts on the ledger entity so discovery
      // and clone verification can read ownership from the graph, not just the
      // sprite's index.
      if (vcs.repoId) {
        const ledger = `ledger:${vcs.repoId}`;
        result.addFacts.push(
          { e: ledger, a: 'type', v: 'Ledger' },
          { e: ledger, a: 'repoId', v: vcs.repoId },
        );
        if (vcs.repoOwner) {
          result.addFacts.push({ e: ledger, a: 'owner', v: vcs.repoOwner });
        }
        if (vcs.repoName) {
          result.addFacts.push({ e: ledger, a: 'name', v: vcs.repoName });
        }
        if (vcs.projectKind) {
          result.addFacts.push({ e: ledger, a: 'kind', v: vcs.projectKind });
        }
        if (vcs.signedBy) {
          result.addFacts.push({
            e: ledger,
            a: 'attestedBy',
            v: vcs.signedBy,
          });
        }
      }
      break;
    }
  }

  if (!GENERIC_STORE_KINDS.has(op.kind)) applyDeclaredCardinality(result);

  return result;
}
