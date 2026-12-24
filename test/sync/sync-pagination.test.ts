/**
 * Tests for sequential pull-driven pagination (`want -> ops -> ack`),
 * byte-budget slicing, loop/rejection guards, and end-to-end multi-page
 * convergence over IrohSyncTransport + TrellisVcsSyncPeer.
 */

import { describe, test, expect, onTestFinished } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import {
  DEFAULT_MAX_BATCH_OPS,
  SyncEngine,
  sliceOpsPage,
} from '../../src/sync/sync-engine.js';
import { MemorySyncRoom } from '../../src/sync/memory-room.js';
import { MemoryTransport } from '../../src/sync/memory-transport.js';
import { IrohSyncTransport } from '../../src/sync/iroh-transport.js';
import { TrellisVcsSyncPeer } from '../../src/sync/vcs-sync-peer.js';
import { TrellisVcsEngine } from '../../src/engine.js';
import { createVcsOp } from '../../src/vcs/ops.js';
import type { VcsOp } from '../../src/vcs/types.js';
import type { SyncMessage, SyncTransport, PeerId } from '../../src/sync/types.js';
import { PROTOCOL_VERSION } from '../../src/sync/types.js';

function makeChain(count: number, payloadSize = 0): VcsOp[] {
  const pad = payloadSize > 0 ? 'x'.repeat(payloadSize) : undefined;
  const ops: VcsOp[] = [];
  for (let i = 0; i < count; i++) {
    ops.push({
      hash: `op-${String(i).padStart(4, '0')}`,
      kind: 'vcs:fileModify',
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      agentId: 'test',
      previousHash: i > 0 ? `op-${String(i - 1).padStart(4, '0')}` : undefined,
      vcs: pad ? { filePath: `f-${i}.ts`, content: pad } : { filePath: `f-${i}.ts` },
    } as unknown as VcsOp);
  }
  return ops;
}

describe('sliceOpsPage', () => {
  test('splits by maxOps and emits nextCursor', () => {
    const ops = makeChain(7);
    const p1 = sliceOpsPage(ops, 3, 1024 * 1024);
    expect(p1.page.map((o) => o.hash)).toEqual(['op-0000', 'op-0001', 'op-0002']);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBe('op-0002');

    const p2 = sliceOpsPage(ops.slice(3), 3, 1024 * 1024);
    expect(p2.page.map((o) => o.hash)).toEqual(['op-0003', 'op-0004', 'op-0005']);
    expect(p2.hasMore).toBe(true);
    expect(p2.nextCursor).toBe('op-0005');

    const p3 = sliceOpsPage(ops.slice(6), 3, 1024 * 1024);
    expect(p3.page.map((o) => o.hash)).toEqual(['op-0006']);
    expect(p3.hasMore).toBe(false);
    expect(p3.nextCursor).toBeUndefined();
  });

  test('splits by maxBytes even when maxOps is large', () => {
    const ops = makeChain(6, 500);
    // Each op is ~650 bytes; a 1500-byte budget fits 2 ops per page.
    const p1 = sliceOpsPage(ops, 500, 1500);
    expect(p1.page.length).toBe(2);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBe('op-0001');
  });

  test('emits a single oversized op to guarantee forward progress', () => {
    const ops = makeChain(2, 5000);
    const p1 = sliceOpsPage(ops, 500, 100);
    expect(p1.page.length).toBe(1);
    expect(p1.page[0].hash).toBe('op-0000');
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBe('op-0000');
  });
});

describe('SyncEngine sequential pagination', () => {
  test('pulls multiple pages strictly sequentially (want -> ops -> ack -> want)', async () => {
    const tA = new MemoryTransport('peer-a');
    const tB = new MemoryTransport('peer-b');
    MemoryTransport.connect(tA, tB);

    const serverOps = makeChain(11);
    const clientOps: VcsOp[] = [];
    const wireLog: string[] = [];

    // Spy on outbound messages from both transports to verify strict ordering.
    const origSendA = tA.send.bind(tA);
    tA.send = async (peerId, msg) => {
      wireLog.push(`A->B:${msg.type}`);
      return origSendA(peerId, msg);
    };
    const origSendB = tB.send.bind(tB);
    tB.send = async (peerId, msg) => {
      wireLog.push(`B->A:${msg.type}`);
      return origSendB(peerId, msg);
    };

    new SyncEngine({
      localPeerId: 'peer-a',
      transport: tA,
      getLocalOps: () => serverOps,
      onOpsReceived: () => {},
      maxBatchOps: 4,
    });

    const client = new SyncEngine({
      localPeerId: 'peer-b',
      transport: tB,
      getLocalOps: () => clientOps,
      onOpsReceived: (ops) => {
        // Causal order invariant: every incoming op's parent must already exist.
        for (const op of ops) {
          if (op.previousHash) {
            expect(clientOps.some((existing) => existing.hash === op.previousHash)).toBe(true);
          }
          clientOps.push(op);
        }
      },
      maxBatchOps: 4,
    });

    const info = await client.pullPaginated('peer-a', { maxOps: 4 });
    expect(info.pages).toBe(3); // 4 + 4 + 3
    expect(info.opsReceived).toBe(11);
    expect(info.remoteTotalOps).toBe(11);
    expect(info.remoteHeadHash).toBe('op-0010');
    expect(info.abortedReason).toBeUndefined();
    expect(clientOps.map((o) => o.hash)).toEqual(serverOps.map((o) => o.hash));

    // Verify strict want -> ops -> ack ordering per page (no concurrent ops).
    expect(wireLog).toEqual([
      'B->A:want', 'A->B:ops', 'B->A:ack',
      'B->A:want', 'A->B:ops', 'B->A:ack',
      'B->A:want', 'A->B:ops', 'B->A:ack',
    ]);
  });

  test('paginates by byte budget for large payloads', async () => {
    const tA = new MemoryTransport('peer-a');
    const tB = new MemoryTransport('peer-b');
    MemoryTransport.connect(tA, tB);

    const serverOps = makeChain(10, 1024);
    const clientOps: VcsOp[] = [];
    const maxBytes = 2800; // fits ~2 ops per page
    const frameSizes: number[] = [];

    const origSendA = tA.send.bind(tA);
    tA.send = async (peerId, msg) => {
      if (msg.type === 'ops') {
        frameSizes.push(Buffer.byteLength(JSON.stringify(msg), 'utf8'));
      }
      return origSendA(peerId, msg);
    };

    new SyncEngine({
      localPeerId: 'peer-a',
      transport: tA,
      getLocalOps: () => serverOps,
      onOpsReceived: () => {},
    });

    const client = new SyncEngine({
      localPeerId: 'peer-b',
      transport: tB,
      getLocalOps: () => clientOps,
      onOpsReceived: (ops) => {
        clientOps.push(...ops);
      },
    });

    const info = await client.pullPaginated('peer-a', { maxOps: 100, maxBytes });
    expect(info.pages).toBeGreaterThanOrEqual(5);
    expect(clientOps.length).toBe(10);
    // Every serialized `ops` frame stays near the byte budget (plus small envelope overhead).
    for (const sz of frameSizes) {
      expect(sz).toBeLessThan(maxBytes + 512);
    }
  });

  test('resolves immediately when peer is empty or already caught up', async () => {
    const tA = new MemoryTransport('peer-a');
    const tB = new MemoryTransport('peer-b');
    MemoryTransport.connect(tA, tB);

    const serverOps = makeChain(3);
    const clientOps = [...serverOps];

    new SyncEngine({
      localPeerId: 'peer-a',
      transport: tA,
      getLocalOps: () => serverOps,
      onOpsReceived: () => {},
    });

    const client = new SyncEngine({
      localPeerId: 'peer-b',
      transport: tB,
      getLocalOps: () => clientOps,
      onOpsReceived: () => {},
    });

    const info = await client.pullPaginated('peer-a', {
      afterHash: 'op-0002',
      timeoutMs: 2000,
    });
    expect(info.pages).toBe(1);
    expect(info.opsReceived).toBe(0);
    expect(info.remoteTotalOps).toBe(3);
    expect(info.remoteHeadHash).toBe('op-0002');
  });

  test('continues paging past all-duplicate prefix pages until unseen suffix lands', async () => {
    const tA = new MemoryTransport('peer-a');
    const tB = new MemoryTransport('peer-b');
    MemoryTransport.connect(tA, tB);

    const serverOps = makeChain(9);
    const clientOps = serverOps.slice(0, 5); // already has first 5 ops

    new SyncEngine({
      localPeerId: 'peer-a',
      transport: tA,
      getLocalOps: () => serverOps,
      onOpsReceived: () => {},
    });

    const client = new SyncEngine({
      localPeerId: 'peer-b',
      transport: tB,
      getLocalOps: () => clientOps,
      onOpsReceived: (ops) => {
        clientOps.push(...ops);
      },
    });

    // Pull from beginning (no afterHash) with maxOps: 3 -> page 1 is 100% dupes.
    const info = await client.pullPaginated('peer-a', { maxOps: 3 });
    expect(info.pages).toBe(3);
    expect(clientOps.map((o) => o.hash)).toEqual(serverOps.map((o) => o.hash));
  });

  test('aborts pagination early on terminal unknown-signer rejection', async () => {
    const tA = new MemoryTransport('peer-a');
    const tB = new MemoryTransport('peer-b');
    MemoryTransport.connect(tA, tB);

    const serverOps = makeChain(20);

    new SyncEngine({
      localPeerId: 'peer-a',
      transport: tA,
      getLocalOps: () => serverOps,
      onOpsReceived: () => {},
    });

    const client = new SyncEngine({
      localPeerId: 'peer-b',
      transport: tB,
      getLocalOps: () => [],
      onOpsReceived: (ops) => ({
        rejections: ops.map((o) => ({
          hash: o.hash,
          reason: 'unknown-signer',
          details: 'unpaired device',
        })),
      }),
    });

    const info = await client.pullPaginated('peer-a', { maxOps: 4 });
    expect(info.pages).toBe(1); // stopped after page 1 instead of pulling all 5 pages
    expect(info.abortedReason).toBe('unknown-signer');
  });

  test('aborts on repeated nextCursor from a buggy peer instead of looping', async () => {
    const ops = makeChain(2);
    let handler: ((msg: SyncMessage) => void | Promise<void>) | undefined;
    let wants = 0;

    const fakeTransport: SyncTransport = {
      peers: (): PeerId[] => [{ id: 'bad-peer', name: 'bad-peer' }],
      onMessage: (h) => {
        handler = h;
      },
      send: async (_peerId, msg) => {
        if (msg.type === 'want') {
          wants += 1;
          await handler?.({
            version: PROTOCOL_VERSION,
            type: 'ops',
            peerId: 'bad-peer',
            ops,
            hasMore: true,
            nextCursor: 'stuck-cursor',
          });
        }
      },
    };

    const client = new SyncEngine({
      localPeerId: 'client',
      transport: fakeTransport,
      getLocalOps: () => [],
      onOpsReceived: () => {},
    });

    const info = await client.pullPaginated('bad-peer', { maxOps: 2 });
    expect(info.abortedReason).toBe('repeated-cursor');
    expect(wants).toBe(2); // initial want + 1 follow-up before detecting repeat
  });

  test('handleHave push path paginates large tails sequentially', async () => {
    const tA = new MemoryTransport('peer-a');
    const tB = new MemoryTransport('peer-b');
    MemoryTransport.connect(tA, tB);

    const opsA = makeChain(10);
    const opsB = [opsA[0]];

    const engineA = new SyncEngine({
      localPeerId: 'peer-a',
      transport: tA,
      getLocalOps: () => opsA,
      onOpsReceived: () => {},
      maxBatchOps: 3,
    });

    new SyncEngine({
      localPeerId: 'peer-b',
      transport: tB,
      getLocalOps: () => opsB,
      onOpsReceived: (ops) => {
        opsB.push(...ops);
      },
      maxBatchOps: 3,
    });

    await engineA.pushTo('peer-b');
    expect(opsB.map((o) => o.hash)).toEqual(opsA.map((o) => o.hash));
  });
});

/** Ops with real hashes, which rooms verify before accepting. */
async function makeHashedChain(count: number): Promise<VcsOp[]> {
  const ops: VcsOp[] = [];
  for (let i = 0; i < count; i++) {
    ops.push(
      await createVcsOp('vcs:decisionRecord', {
        agentId: 'agent:test',
        previousHash: ops[ops.length - 1]?.hash,
        vcs: { decisionId: `DEC-${i}`, decisionContext: `op ${i}` },
      }),
    );
  }
  return ops;
}

/** Applies ops the way the engine does: an op whose parent is missing is rejected. */
function causalLog() {
  const ops: VcsOp[] = [];
  const known = new Set<string>();
  const integrate = (incoming: VcsOp[]) => {
    const rejections: { hash: string; reason: 'missing-dependency' }[] = [];
    for (const op of incoming) {
      if (op.previousHash && !known.has(op.previousHash)) {
        rejections.push({ hash: op.hash, reason: 'missing-dependency' });
        continue;
      }
      ops.push(op);
      known.add(op.hash);
    }
    return { rejections };
  };
  return { ops, integrate };
}

describe('pagination against peers that do not page (TRL-398)', () => {
  async function roomWith(ops: VcsOp[]) {
    const room = new MemorySyncRoom('room');
    const seeder = room.connectPeer('seeder');
    if (ops.length > 0) {
      await seeder.send('room', {
        version: PROTOCOL_VERSION,
        type: 'ops',
        peerId: 'seeder',
        ops,
      });
    }
    expect(room.getOpCount()).toBe(ops.length);
    const log = causalLog();
    const fresh = new SyncEngine({
      localPeerId: 'fresh',
      transport: room.connectPeer('fresh'),
      getLocalOps: () => log.ops,
      onOpsReceived: log.integrate,
    });
    return { fresh, log };
  }

  // More ops than one page, so a tail snapshot would miss their ancestors.
  const ROOM_OPS = DEFAULT_MAX_BATCH_OPS + 100;

  test('a fresh peer gets every op in a room longer than one page', async () => {
    const ops = await makeHashedChain(ROOM_OPS);

    const viaPullAll = await roomWith(ops);
    await viaPullAll.fresh.pullAllFrom('room');
    expect(viaPullAll.log.ops.length).toBe(ROOM_OPS);

    const viaPaginated = await roomWith(ops);
    const info = await viaPaginated.fresh.pullPaginated('room', { timeoutMs: 2000 });
    expect(info.abortedReason).toBeUndefined();
    expect(viaPaginated.log.ops.length).toBe(ROOM_OPS);
  });

  test('a paginated pull from an empty room finishes instead of timing out', async () => {
    const { fresh } = await roomWith([]);
    const info = await fresh.pullPaginated('room', { timeoutMs: 1000 });
    expect(info.opsReceived).toBe(0);
  });

  /** Sends one raw message to a serving engine and collects its `ops` replies. */
  async function repliesTo(message: SyncMessage, serverOps: VcsOp[]) {
    const server = new MemoryTransport('server');
    const old = new MemoryTransport('old');
    MemoryTransport.connect(server, old);
    const replies: Extract<SyncMessage, { type: 'ops' }>[] = [];
    old.onMessage((msg) => {
      if (msg.type === 'ops') replies.push(msg);
    });
    new SyncEngine({
      localPeerId: 'server',
      transport: server,
      getLocalOps: () => serverOps,
      onOpsReceived: () => {},
      maxBatchOps: 4,
    });
    await old.send('server', message);
    return replies;
  }

  test('a peer that sends no page limits gets the full log, on want and on have', async () => {
    const serverOps = makeChain(11);
    const base = { version: PROTOCOL_VERSION, peerId: 'old' };

    const want = await repliesTo({ ...base, type: 'want', wantHashes: [] }, serverOps);
    expect(want.map((m) => m.ops.length)).toEqual([11]);

    const have = await repliesTo(
      { ...base, type: 'have', heads: { main: 'op-0000' }, opCount: 1 },
      serverOps,
    );
    expect(have.map((m) => m.ops.length)).toEqual([10]);
  });

  test('the responder never sends a page above its own limit', async () => {
    const base = { version: PROTOCOL_VERSION, peerId: 'old', type: 'want' as const, wantHashes: [] };
    const sizeFor = async (limits: { pageOps?: number; pageBytes?: number }) =>
      (await repliesTo({ ...base, ...limits }, makeChain(11)))[0]!.ops.length;

    expect(await sizeFor({ pageOps: 1000 })).toBe(4);
    expect(await sizeFor({ pageOps: 0, pageBytes: 0 })).toBe(4);
    expect(await sizeFor({ pageBytes: 1024 * 1024 })).toBe(4);
    expect(await sizeFor({ pageOps: 2 })).toBe(2); // a smaller request is honored
  });
});

describe('IrohSyncTransport + TrellisVcsSyncPeer paginated pull', () => {
  test('syncs multiple sequential QUIC pages without out-of-order or missing-dependency failures', async () => {
    const root = join(tmpdir(), `trellis-iroh-paginated-${randomUUID()}`);
    const rootA = join(root, 'a');
    const rootB = join(root, 'b');
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));

    const engineA = new TrellisVcsEngine({ rootPath: rootA, agentId: 'agent:a' });
    await engineA.initRepo();
    const engineB = new TrellisVcsEngine({ rootPath: rootB, agentId: 'agent:b' });
    await engineB.initRepo();

    // Create 12 issues with sizable descriptions on A so both maxOps and maxBytes paginate.
    const body = 'A'.repeat(1500);
    for (let i = 0; i < 12; i++) {
      await engineA.createIssue(`Paginated issue ${i + 1}`, {
        description: `${body}-${i}`,
      });
    }
    const targetOps = engineA.getOpCount();
    const beforeB = engineB.getOpCount();
    expect(targetOps).toBeGreaterThanOrEqual(12);

    const transportA = await IrohSyncTransport.create({ disableRelay: true });
    onTestFinished(() => transportA.close());
    const transportB = await IrohSyncTransport.create({ disableRelay: true });
    onTestFinished(() => transportB.close());

    new TrellisVcsSyncPeer({
      peerId: transportA.localId(),
      engine: engineA,
      transport: transportA,
      maxBatchOps: 3,
      maxBatchBytes: 6000,
    });

    const peerB = new TrellisVcsSyncPeer({
      peerId: transportB.localId(),
      engine: engineB,
      transport: transportB,
      maxBatchOps: 3,
      maxBatchBytes: 6000,
    });

    const ticketA = transportA.ticket();
    const derivedId = IrohSyncTransport.endpointIdFromTicket(ticketA);
    expect(derivedId).toBe(transportA.localId());

    await transportB.connectToPeer(ticketA, derivedId, derivedId);

    const res = await peerB.pullPaginated(derivedId, {
      maxOps: 3,
      maxBytes: 6000,
      timeoutMs: 15000,
    });

    expect(res.pull.abortedReason).toBeUndefined();
    expect(res.pull.pages).toBeGreaterThanOrEqual(4);
    expect(res.rejected).toBe(0);
    expect(res.applied).toBe(targetOps);
    expect(engineB.getOpCount()).toBe(beforeB + targetOps);
    expect(engineB.listIssues().length).toBe(12);

    // Second pull when already caught up resolves immediately with 0 new ops.
    const remoteHead = res.pull.remoteHeadHash;
    expect(remoteHead).toBeTruthy();
    const second = await peerB.pullPaginated(derivedId, {
      afterHash: remoteHead,
      maxOps: 3,
      maxBytes: 6000,
      timeoutMs: 5000,
    });
    expect(second.pull.pages).toBe(1);
    expect(second.pull.opsReceived).toBe(0);
    expect(second.applied).toBe(0);
  }, 30000);
});
