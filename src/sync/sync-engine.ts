/**
 * Sync Engine
 *
 * DESIGN.md §10.5 — Peer sync protocol.
 * Coordinates push/pull of ops between peers using a transport layer.
 * Supports both linear (fast-forward only) and CRDT (concurrent append)
 * branch modes.
 */

import type { VcsOp } from '../vcs/types.js';
import type {
  SyncTransport,
  SyncMessage,
  SyncNackMessage,
  SyncDeviceRevokedMessage,
  SyncState,
  PeerId,
  BranchPolicy,
  NackReason,
} from './types.js';
import {
  PROTOCOL_VERSION,
  MIN_SUPPORTED_VERSION,
  MAX_SUPPORTED_VERSION,
} from './types.js';
import { DEFAULT_SNAPSHOT_MAX_OPS } from './room-core.js';
import { reconcile, findForkPoint, type ReconcileResult } from './reconciler.js';

/** Default maximum ops per `ops` wire page. */
export const DEFAULT_MAX_BATCH_OPS = 500;
/** Default maximum serialized byte budget per `ops` wire page (2 MiB, well below Iroh's 16 MiB cap). */
export const DEFAULT_MAX_BATCH_BYTES = 2 * 1024 * 1024;

/** Terminal rejection reasons that should abort further paginated pulling from a peer. */
const ABORT_PULL_REASONS = new Set<NackReason>([
  'unknown-signer',
  'invalid-signature',
  'unauthorized',
  'rate_limited',
  'protocol-version',
]);

/** Summary emitted when a paginated pull session finishes or aborts. */
export interface PullCompleteInfo {
  peerId: string;
  pages: number;
  opsReceived: number;
  remoteHeadHash?: string;
  remoteTotalOps?: number;
  abortedReason?: string;
}

export interface PullPaginatedOptions {
  /** Start strictly after this op hash (omit to pull from the start of the remote log). */
  afterHash?: string;
  /** Per-page op count cap (defaults to SyncEngine's `maxBatchOps`). */
  maxOps?: number;
  /** Per-page byte budget (defaults to SyncEngine's `maxBatchBytes`). */
  maxBytes?: number;
  /** Optional wall-clock timeout in ms (0 or omitted = no engine-level timeout). */
  timeoutMs?: number;
}

interface ActivePullSession {
  peerId: string;
  maxOps: number;
  maxBytes: number;
  pages: number;
  opsReceived: number;
  seenCursors: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
  resolve: (info: PullCompleteInfo) => void;
  reject: (err: Error) => void;
}

// ---------------------------------------------------------------------------
// Op-received result
// ---------------------------------------------------------------------------

/**
 * Per-op rejection returned by `onOpsReceived`. Translated into one or more
 * `nack` messages on the wire, grouped by `reason`.
 */
export interface OpsReceivedRejection {
  hash: string;
  reason: NackReason;
  details?: string;
}

/**
 * Optional return value of `onOpsReceived`. When present, the engine uses it
 * to send precise `nack` messages and to compute the `ack` set (incoming
 * hashes minus rejected). When absent, all incoming ops are ack'd and no
 * nack is sent — preserving the original SyncEngine semantics.
 */
export interface OpsReceivedResult {
  rejections: OpsReceivedRejection[];
}

/**
 * Bounded local-ops reader for the message path (TRL-20 spike).
 *
 * The classic `getLocalOps: () => VcsOp[]` closure forces every sync message
 * (have/want/ops) to materialize the entire local log in heap. A reader
 * replaces those calls with bounded queries so a tail catch-up only touches
 * the tail.
 */
export interface LocalOpsReader {
  /** Total number of local ops (no materialization). */
  count(): number;
  /** Last local op (no materialization). */
  lastOp(): VcsOp | undefined;
  /** Whether a given op hash exists locally (single lookup). */
  has(hash: string): boolean;
  /** Ops strictly after a hash (bounded tail read). */
  opsAfter(afterHash: string): VcsOp[];
  /** Op at a 0-based index (bounded probe; SQLite `LIMIT 1 OFFSET`). */
  getOpAtIndex(index: number): VcsOp | undefined;
  /** Full fallback: the entire local op set. Rare (full push / reconcile). */
  all(): VcsOp[];
}

// ---------------------------------------------------------------------------
// Sync Engine
// ---------------------------------------------------------------------------

export class SyncEngine {
  private localPeerId: string;
  private state: SyncState;
  private transport: SyncTransport;
  private getLocalOps: () => VcsOp[];
  private opsReader?: LocalOpsReader;
  private onOpsReceived: (
    ops: VcsOp[],
  ) => void | OpsReceivedResult | Promise<void | OpsReceivedResult>;
  private onNackReceived?: (nack: SyncNackMessage) => void | Promise<void>;
  private onDeviceRevoked?: (
    msg: SyncDeviceRevokedMessage,
  ) => void | Promise<void>;
  private onPullComplete?: (info: PullCompleteInfo) => void | Promise<void>;
  private branchPolicy: BranchPolicy;
  private maxBatchOps: number;
  private maxBatchBytes: number;
  private activePulls = new Map<string, ActivePullSession>();
  private passiveSeenCursors = new Map<string, Set<string>>();

  constructor(opts: {
    localPeerId: string;
    transport: SyncTransport;
    getLocalOps: () => VcsOp[];
    opsReader?: LocalOpsReader;
    onOpsReceived: (
      ops: VcsOp[],
    ) => void | OpsReceivedResult | Promise<void | OpsReceivedResult>;
    onNackReceived?: (nack: SyncNackMessage) => void | Promise<void>;
    onDeviceRevoked?: (
      msg: SyncDeviceRevokedMessage,
    ) => void | Promise<void>;
    onPullComplete?: (info: PullCompleteInfo) => void | Promise<void>;
    branchPolicy?: BranchPolicy;
    maxBatchOps?: number;
    maxBatchBytes?: number;
  }) {
    this.localPeerId = opts.localPeerId;
    this.transport = opts.transport;
    this.getLocalOps = opts.getLocalOps;
    this.opsReader = opts.opsReader;
    this.onOpsReceived = opts.onOpsReceived;
    this.onNackReceived = opts.onNackReceived;
    this.onDeviceRevoked = opts.onDeviceRevoked;
    this.onPullComplete = opts.onPullComplete;
    this.branchPolicy = opts.branchPolicy ?? { linear: true };
    this.maxBatchOps = opts.maxBatchOps ?? DEFAULT_MAX_BATCH_OPS;
    this.maxBatchBytes = opts.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;

    this.state = {
      localPeerId: opts.localPeerId,
      peerHeads: new Map(),
      pendingAcks: new Set(),
      lastSync: new Map(),
    };

    // Register message handler
    this.transport.onMessage((msg) => this.handleMessage(msg));
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Initiate a sync with a specific peer.
   * Sends a 'have' message advertising our heads.
   */
  async pushTo(peerId: string): Promise<void> {
    const ops = this.getLocalOps();
    const heads: Record<string, string> = {};
    if (ops.length > 0) {
      heads['main'] = ops[ops.length - 1].hash;
    }

    await this.transport.send(peerId, {
      version: PROTOCOL_VERSION,
      type: 'have',
      peerId: this.localPeerId,
      heads,
      opCount: ops.length,
      pageOps: this.maxBatchOps,
      pageBytes: this.maxBatchBytes,
    });
  }

  /**
   * Request ops from a peer.
   */
  async pullFrom(peerId: string): Promise<void> {
    const lastHash = this.opsReader
      ? this.opsReader.lastOp()?.hash
      : (() => {
          const ops = this.getLocalOps();
          return ops.length > 0 ? ops[ops.length - 1].hash : undefined;
        })();

    await this.transport.send(peerId, {
      version: PROTOCOL_VERSION,
      type: 'want',
      peerId: this.localPeerId,
      wantHashes: [],
      afterHash: lastHash,
      pageOps: this.maxBatchOps,
      pageBytes: this.maxBatchBytes,
    });
  }

  /**
   * Request the peer's complete op set and rely on hash dedupe during ingest.
   */
  async pullAllFrom(peerId: string): Promise<void> {
    await this.transport.send(peerId, {
      version: PROTOCOL_VERSION,
      type: 'want',
      peerId: this.localPeerId,
      wantHashes: [],
      pageOps: this.maxBatchOps,
      pageBytes: this.maxBatchBytes,
    });
  }

  /**
   * Sequentially pull all missing ops from a peer, one bounded page per
   * `want -> ops -> ack` round-trip, resolving when the peer signals
   * `hasMore: false` (or aborting on terminal rejection/cursor loop/timeout).
   *
   * Because only one `ops` page is in flight at a time, batches cannot arrive
   * out of order even over per-message QUIC connections (IrohSyncTransport),
   * preventing false `missing-dependency` rejections and premature exit.
   */
  async pullPaginated(
    peerId: string,
    opts?: PullPaginatedOptions,
  ): Promise<PullCompleteInfo> {
    const existing = this.activePulls.get(peerId);
    if (existing) {
      if (existing.timer) clearTimeout(existing.timer);
      this.activePulls.delete(peerId);
      existing.reject(new Error(`Superseded by a new pullPaginated(${peerId}) call`));
    }

    const maxOps = opts?.maxOps ?? this.maxBatchOps;
    const maxBytes = opts?.maxBytes ?? this.maxBatchBytes;

    return new Promise<PullCompleteInfo>((resolve, reject) => {
      const session: ActivePullSession = {
        peerId,
        maxOps,
        maxBytes,
        pages: 0,
        opsReceived: 0,
        seenCursors: new Set(opts?.afterHash ? [opts.afterHash] : []),
        resolve,
        reject,
      };

      if (opts?.timeoutMs && opts.timeoutMs > 0) {
        session.timer = setTimeout(() => {
          if (this.activePulls.get(peerId) !== session) return;
          this.activePulls.delete(peerId);
          reject(new Error(`Timed out pulling ops from ${peerId} after ${opts.timeoutMs}ms (received ${session.opsReceived} ops across ${session.pages} pages)`));
        }, opts.timeoutMs);
      }

      // Register BEFORE sending so synchronous transports (MemoryTransport)
      // see the active session inside handleOps.
      this.activePulls.set(peerId, session);

      this.transport
        .send(peerId, {
          version: PROTOCOL_VERSION,
          type: 'want',
          peerId: this.localPeerId,
          wantHashes: [],
          afterHash: opts?.afterHash,
          pageOps: maxOps,
          pageBytes: maxBytes,
        })
        .catch((err) => {
          if (this.activePulls.get(peerId) === session) {
            if (session.timer) clearTimeout(session.timer);
            this.activePulls.delete(peerId);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
    });
  }

  /**
   * Request a truncated tail snapshot from a room peer (late-joiner catch-up).
   * The room replies with a `snapshot` message handled like `ops`.
   */
  async requestSnapshot(
    peerId: string,
    maxOps = DEFAULT_SNAPSHOT_MAX_OPS,
  ): Promise<void> {
    await this.transport.send(peerId, {
      version: PROTOCOL_VERSION,
      type: 'sync-snapshot',
      peerId: this.localPeerId,
      maxOps,
    });
  }

  /**
   * Send all our ops to a peer (full push).
   */
  async sendOps(peerId: string, ops?: VcsOp[]): Promise<void> {
    const opsToSend = ops ?? this.getLocalOps();
    await this.sendOpsMessage(peerId, opsToSend);
  }

  /**
   * Internal: send an `ops` message and track outbound hashes in
   * `pendingAcks` until the receiver acks or nacks them. All three sites
   * that emit `ops` (sendOps, handleHave, handleWant) route through here so
   * pendingAcks reflects every outbound op uniformly.
   */
  private async sendOpsMessage(
    peerId: string,
    ops: VcsOp[],
    meta?: {
      hasMore?: boolean;
      nextCursor?: string;
      totalOps?: number;
      headHash?: string;
      allowEmpty?: boolean;
    },
  ): Promise<void> {
    if (ops.length === 0 && !meta?.allowEmpty) return;
    for (const op of ops) {
      this.state.pendingAcks.add(op.hash);
    }
    const payload: Extract<SyncMessage, { type: 'ops' }> = {
      version: PROTOCOL_VERSION,
      type: 'ops',
      peerId: this.localPeerId,
      ops,
    };
    if (meta?.hasMore !== undefined) payload.hasMore = meta.hasMore;
    if (meta?.nextCursor !== undefined) payload.nextCursor = meta.nextCursor;
    if (meta?.totalOps !== undefined) payload.totalOps = meta.totalOps;
    if (meta?.headHash !== undefined) payload.headHash = meta.headHash;
    await this.transport.send(peerId, payload);
  }

  private getLocalSummary(): { totalOps: number; headHash?: string } {
    if (this.opsReader) {
      return {
        totalOps: this.opsReader.count(),
        headHash: this.opsReader.lastOp()?.hash,
      };
    }
    const ops = this.getLocalOps();
    return {
      totalOps: ops.length,
      headHash: ops.length > 0 ? ops[ops.length - 1].hash : undefined,
    };
  }

  private async finishPullSession(
    peerId: string,
    info: Omit<PullCompleteInfo, 'peerId' | 'pages' | 'opsReceived'>,
  ): Promise<void> {
    this.passiveSeenCursors.delete(peerId);
    const session = this.activePulls.get(peerId);
    if (session) {
      if (session.timer) clearTimeout(session.timer);
      this.activePulls.delete(peerId);
      const result: PullCompleteInfo = {
        peerId,
        pages: session.pages,
        opsReceived: session.opsReceived,
        ...info,
      };
      session.resolve(result);
      await this.onPullComplete?.(result);
      return;
    }
    if (this.onPullComplete) {
      await this.onPullComplete({
        peerId,
        pages: 1,
        opsReceived: 0,
        ...info,
      });
    }
  }

  /**
   * Reconcile our ops with a remote peer's ops.
   */
  reconcileWith(remoteOps: VcsOp[]): ReconcileResult {
    const localOps = this.getLocalOps();
    return reconcile(localOps, remoteOps);
  }

  /**
   * Get current sync state.
   */
  getState(): SyncState {
    return this.state;
  }

  /**
   * Get branch policy.
   */
  getBranchPolicy(): BranchPolicy {
    return this.branchPolicy;
  }

  /**
   * Set branch policy.
   */
  setBranchPolicy(policy: BranchPolicy): void {
    this.branchPolicy = policy;
  }

  /**
   * List known peers.
   */
  listPeers(): PeerId[] {
    return this.transport.peers();
  }

  // -------------------------------------------------------------------------
  // Message handling
  // -------------------------------------------------------------------------

  private async handleMessage(msg: SyncMessage): Promise<void> {
    // Protocol version gate. A message with an unsupported version is
    // rejected with a `protocol-version` nack and not dispatched. The nack
    // itself uses PROTOCOL_VERSION so a v2 sender can interpret our reply.
    if (
      typeof msg.version !== 'number' ||
      msg.version < MIN_SUPPORTED_VERSION ||
      msg.version > MAX_SUPPORTED_VERSION
    ) {
      await this.transport.send(msg.peerId, {
        version: PROTOCOL_VERSION,
        type: 'nack',
        peerId: this.localPeerId,
        refs: [],
        reason: 'protocol-version',
        details:
          `Unsupported protocol version ${msg.version}; ` +
          `supported range is ${MIN_SUPPORTED_VERSION}-${MAX_SUPPORTED_VERSION}.`,
      });
      return;
    }

    switch (msg.type) {
      case 'have':
        await this.handleHave(msg);
        break;
      case 'want':
        await this.handleWant(msg);
        break;
      case 'ops':
        await this.handleOps(msg);
        break;
      case 'ack':
        this.handleAck(msg);
        break;
      case 'nack':
        await this.handleNack(msg);
        break;
      case 'snapshot':
        await this.handleSnapshot(msg);
        break;
      case 'sync-snapshot':
        break;
      case 'device-revoked':
        await this.handleDeviceRevoked(msg);
        break;
    }
  }

  private async handleDeviceRevoked(
    msg: SyncDeviceRevokedMessage,
  ): Promise<void> {
    await this.onDeviceRevoked?.(msg);
  }

  private async handleSnapshot(
    msg: Extract<SyncMessage, { type: 'snapshot' }>,
  ): Promise<void> {
    if (msg.ops.length === 0) return;
    await this.handleOps({
      version: msg.version,
      type: 'ops',
      peerId: msg.peerId,
      ops: msg.ops,
    });
  }

  private async handleHave(
    msg: Extract<SyncMessage, { type: 'have' }>,
  ): Promise<void> {
    // Store peer heads
    this.state.peerHeads.set(msg.peerId, msg.heads);

    // Bounded reads when a reader is present, else the classic whole-log load.
    const localOps = this.opsReader ? undefined : this.getLocalOps();
    const localCount = this.opsReader ? this.opsReader.count() : localOps!.length;
    const lastHash = this.opsReader
      ? this.opsReader.lastOp()?.hash
      : localOps!.length > 0
        ? localOps![localOps!.length - 1].hash
        : undefined;

    // Check if peer has ops we don't
    for (const [, hash] of Object.entries(msg.heads)) {
      const localHasHash = this.opsReader
        ? this.opsReader.has(hash)
        : localOps!.some((o) => o.hash === hash);
      if (!localHasHash) {
        // Peer is ahead — request their ops (bounded per page)
        const afterHash = msg.opCount > localCount ? undefined : lastHash;
        await this.transport.send(msg.peerId, {
          version: PROTOCOL_VERSION,
          type: 'want',
          peerId: this.localPeerId,
          wantHashes: [],
          afterHash,
          pageOps: this.maxBatchOps,
          pageBytes: this.maxBatchBytes,
        });
        return;
      }
    }

    if (msg.opCount > localCount) {
      await this.transport.send(msg.peerId, {
        type: 'want',
        version: PROTOCOL_VERSION,
        peerId: this.localPeerId,
        wantHashes: [],
        pageOps: this.maxBatchOps,
        pageBytes: this.maxBatchBytes,
      });
      return;
    }

    // Check if we have ops they don't — push them. A receiver that can page gets
    // the first page and pulls the rest via `want(afterHash: nextCursor)`.
    const peerOpCount = msg.opCount;
    if (localCount > peerOpCount) {
      const tail = this.opsReader
        ? opsTailFromCount(this.opsReader, peerOpCount)
        : localOps!.slice(peerOpCount);
      const { page, hasMore, nextCursor } = this.pageFor(msg, tail);
      await this.sendOpsMessage(msg.peerId, page, {
        hasMore,
        nextCursor,
        totalOps: localCount,
        headHash: lastHash,
      });
    }
  }

  private async handleWant(
    msg: Extract<SyncMessage, { type: 'want' }>,
  ): Promise<void> {
    let opsToSend: VcsOp[];

    if (msg.afterHash) {
      if (this.opsReader) {
        // Bounded tail read: only the ops after the peer's cursor hash.
        opsToSend = this.opsReader.opsAfter(msg.afterHash);
      } else {
        const localOps = this.getLocalOps();
        const idx = localOps.findIndex((o) => o.hash === msg.afterHash);
        opsToSend = idx >= 0 ? localOps.slice(idx + 1) : localOps;
      }
    } else if (msg.wantHashes.length > 0) {
      const localOps = this.getLocalOps();
      const wanted = new Set(msg.wantHashes);
      opsToSend = localOps.filter((o) => wanted.has(o.hash));
    } else {
      opsToSend = this.opsReader ? this.opsReader.all() : this.getLocalOps();
    }

    const { page, hasMore, nextCursor } = this.pageFor(msg, opsToSend);
    const { totalOps, headHash } = this.getLocalSummary();

    await this.sendOpsMessage(msg.peerId, page, {
      hasMore,
      nextCursor,
      totalOps,
      headHash,
      allowEmpty: canPage(msg),
    });
  }

  /**
   * The part of `ops` to send in reply to `msg`. A peer that did not ask for
   * pages ignores `hasMore`, so it gets everything; truncating it would strand
   * it on page one, since its next pull starts over. Otherwise the smaller of
   * the two sides' limits wins, so a requester cannot make us build a frame
   * above our own cap.
   */
  private pageFor(
    msg: PageLimits,
    ops: VcsOp[],
  ): ReturnType<typeof sliceOpsPage> {
    if (!canPage(msg)) return { page: ops, hasMore: false };
    return sliceOpsPage(
      ops,
      smallerLimit(msg.pageOps, this.maxBatchOps),
      smallerLimit(msg.pageBytes, this.maxBatchBytes),
    );
  }

  private async handleOps(
    msg: Extract<SyncMessage, { type: 'ops' }>,
  ): Promise<void> {
    const session = this.activePulls.get(msg.peerId);
    if (session) {
      session.pages += 1;
      session.opsReceived += msg.ops.length;
    }

    if (msg.ops.length === 0) {
      this.state.lastSync.set(msg.peerId, new Date().toISOString());
      if (msg.hasMore) {
        await this.finishPullSession(msg.peerId, {
          remoteHeadHash: msg.headHash,
          remoteTotalOps: msg.totalOps,
          abortedReason: 'empty-page-with-hasMore',
        });
      } else {
        await this.finishPullSession(msg.peerId, {
          remoteHeadHash: msg.headHash,
          remoteTotalOps: msg.totalOps,
        });
      }
      return;
    }

    let newOpsCount = 0;
    let result: OpsReceivedResult | undefined;
    if (this.branchPolicy.linear) {
      // Linear mode: pre-filter dupes, hand new ops to the integrator.
      const newOps = this.opsReader
        ? msg.ops.filter((o) => !this.opsReader!.has(o.hash))
        : (() => {
            const localOps = this.getLocalOps();
            const localHashes = new Set(localOps.map((o) => o.hash));
            return msg.ops.filter((o) => !localHashes.has(o.hash));
          })();
      newOpsCount = newOps.length;
      if (newOps.length > 0) {
        result = (await this.onOpsReceived(newOps)) ?? undefined;
      }
    } else {
      // CRDT mode: reconcile divergent streams, hand uniqueToB to integrator.
      const reconciled = this.reconcileWith(msg.ops);
      newOpsCount = reconciled.uniqueToB.length;
      if (reconciled.uniqueToB.length > 0) {
        result = (await this.onOpsReceived(reconciled.uniqueToB)) ?? undefined;
      }
    }

    const rejections: OpsReceivedRejection[] = result?.rejections ?? [];

    // Group rejections by reason → emit one nack per reason.
    if (rejections.length > 0) {
      const byReason = new Map<
        NackReason,
        { refs: string[]; details?: string }
      >();
      for (const r of rejections) {
        const entry = byReason.get(r.reason) ?? {
          refs: [],
          details: r.details,
        };
        entry.refs.push(r.hash);
        byReason.set(r.reason, entry);
      }
      for (const [reason, entry] of byReason) {
        await this.transport.send(msg.peerId, {
          version: PROTOCOL_VERSION,
          type: 'nack',
          peerId: this.localPeerId,
          refs: entry.refs,
          reason,
          details: entry.details,
        });
      }
    }

    // Ack = incoming hashes minus rejected. Dupes count as ack'd; sender
    // learns the receiver already has them.
    const rejectedSet = new Set(rejections.map((r) => r.hash));
    const ackHashes = msg.ops
      .map((o) => o.hash)
      .filter((h) => !rejectedSet.has(h));
    if (ackHashes.length > 0) {
      await this.transport.send(msg.peerId, {
        version: PROTOCOL_VERSION,
        type: 'ack',
        peerId: this.localPeerId,
        integrated: ackHashes,
      });
    }

    this.state.lastSync.set(msg.peerId, new Date().toISOString());

    // Stop early if every new op in the page failed a terminal trust/auth gate
    // (e.g., unknown-signer on an unpaired peer) rather than pulling 20+ doomed pages.
    if (
      newOpsCount > 0 &&
      rejections.length >= newOpsCount &&
      rejections.every((r) => ABORT_PULL_REASONS.has(r.reason))
    ) {
      await this.finishPullSession(msg.peerId, {
        remoteHeadHash: msg.headHash,
        remoteTotalOps: msg.totalOps,
        abortedReason: rejections[0].reason,
      });
      return;
    }

    // Sequential pull-driven continuation: ONLY request the next page AFTER
    // the current page has been integrated and ack'd.
    if (msg.hasMore) {
      const cursor = msg.nextCursor ?? msg.ops[msg.ops.length - 1]?.hash;
      const seen =
        session?.seenCursors ??
        (() => {
          let s = this.passiveSeenCursors.get(msg.peerId);
          if (!s) {
            s = new Set();
            this.passiveSeenCursors.set(msg.peerId, s);
          }
          return s;
        })();

      if (!cursor || seen.has(cursor)) {
        await this.finishPullSession(msg.peerId, {
          remoteHeadHash: msg.headHash,
          remoteTotalOps: msg.totalOps,
          abortedReason: !cursor ? 'missing-next-cursor' : 'repeated-cursor',
        });
        return;
      }
      seen.add(cursor);

      await this.transport.send(msg.peerId, {
        version: PROTOCOL_VERSION,
        type: 'want',
        peerId: this.localPeerId,
        wantHashes: [],
        afterHash: cursor,
        pageOps: session?.maxOps ?? this.maxBatchOps,
        pageBytes: session?.maxBytes ?? this.maxBatchBytes,
      });
      return;
    }

    // Terminal page (`hasMore` absent or false): converge pull session.
    await this.finishPullSession(msg.peerId, {
      remoteHeadHash: msg.headHash,
      remoteTotalOps: msg.totalOps,
    });
  }

  private handleAck(msg: Extract<SyncMessage, { type: 'ack' }>): void {
    for (const hash of msg.integrated) {
      this.state.pendingAcks.delete(hash);
    }
    this.state.lastSync.set(msg.peerId, new Date().toISOString());
  }

  private async handleNack(msg: SyncNackMessage): Promise<void> {
    // Refs in a nack were rejected by the peer — drop from pendingAcks so we
    // do not wait on them. The consumer-level handler decides recovery.
    for (const ref of msg.refs) {
      this.state.pendingAcks.delete(ref);
    }
    this.state.lastSync.set(msg.peerId, new Date().toISOString());
    if (this.onNackReceived) {
      await this.onNackReceived(msg);
    }
    // Refused as a caller, not over particular ops: nothing more will come.
    if (msg.reason === 'unauthorized' && msg.refs.length === 0) {
      await this.finishPullSession(msg.peerId, { abortedReason: 'not-approved' });
    }
  }
}

/**
 * Bounded tail from a 0-based op index. With a rowid-cursor backend this is a
 * probe at `index-1` followed by `opsAfter` — reads only the ops the peer is
 * missing, never the whole log. Falls back to a slice for array-based readers.
 */
function opsTailFromCount(reader: LocalOpsReader, startIndex: number): VcsOp[] {
  if (startIndex <= 0) return reader.all();
  const anchor = reader.getOpAtIndex(startIndex - 1);
  return anchor ? reader.opsAfter(anchor.hash) : reader.all();
}

type PageLimits = { pageOps?: number; pageBytes?: number };

/** Whether the peer that sent `msg` understands `hasMore` / `nextCursor`. */
function canPage(msg: PageLimits): boolean {
  return msg.pageOps !== undefined || msg.pageBytes !== undefined;
}

/** The tighter of two limits, where a missing or non-positive one means "none". */
function smallerLimit(a: number | undefined, b: number | undefined): number {
  const limit = (n: number | undefined) => (n && n > 0 ? n : Number.POSITIVE_INFINITY);
  return Math.min(limit(a), limit(b));
}

/**
 * Slice a single wire page bounded by both op count and serialized byte budget.
 * Always emits at least 1 op when `ops` is non-empty so an oversized single op
 * cannot stall pagination into an empty-page loop.
 */
export function sliceOpsPage(
  ops: VcsOp[],
  maxOps: number,
  maxBytes: number,
): { page: VcsOp[]; hasMore: boolean; nextCursor?: string } {
  if (ops.length === 0) return { page: [], hasMore: false };
  const safeMaxOps = maxOps > 0 ? maxOps : ops.length;
  const safeMaxBytes = maxBytes > 0 ? maxBytes : Number.POSITIVE_INFINITY;

  const page: VcsOp[] = [];
  let bytes = 0;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const opBytes = Buffer.byteLength(JSON.stringify(op), 'utf8') + 1;
    if (page.length > 0 && (page.length >= safeMaxOps || bytes + opBytes > safeMaxBytes)) {
      return {
        page,
        hasMore: true,
        nextCursor: page[page.length - 1].hash,
      };
    }
    page.push(op);
    bytes += opBytes;
  }

  return { page, hasMore: false };
}
