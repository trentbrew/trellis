/**
 * A pull lands in a read-only copy per machine (ADR 0060 decision 5, ADR 0072 §3).
 */

import { describe, test, expect, onTestFinished } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { TrellisVcsEngine } from '../../src/engine.js';
import { IrohSyncTransport } from '../../src/sync/iroh-transport.js';
import { findPeerMirror, listPeerMirrors, openPeerMirror, savePeerMirror } from '../../src/sync/peer-mirror.js';
import { TrellisVcsSyncPeer } from '../../src/sync/vcs-sync-peer.js';
import { wireSecretKey } from '../../src/sync/wire-key.js';

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'trellis-peer-mirror-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function store(parent: string, name: string) {
  const root = join(parent, name);
  mkdirSync(root);
  const engine = new TrellisVcsEngine({ rootPath: root, agentId: `agent:${name}` });
  await engine.initRepo();
  await engine.createIssue(`made on ${name}`);
  return { root, engine };
}

async function transport(opts: { onlyFrom?: string } = {}) {
  const t = await IrohSyncTransport.create({ disableRelay: true, ...opts });
  onTestFinished(() => t.close());
  return t;
}

const titles = (engine: TrellisVcsEngine) => engine.listIssues().map((i) => `${i.id} ${i.title}`);
const ID = 'a'.repeat(64);

describe('pulling from another machine', () => {
  test('two machines that each made TRL-1 keep both, and the local store does not change', async () => {
    const dir = scratch();
    const [a, b] = [await store(dir, 'a'), await store(dir, 'b')];
    const id = a.engine.listIssues()[0]!.id;
    expect(b.engine.listIssues()[0]!.id).toBe(id);
    const before = b.engine.getOps().map((op) => op.hash);

    const ta = await transport();
    new TrellisVcsSyncPeer({ peerId: ta.localId(), engine: a.engine, transport: ta, readOnly: true });

    const pull = async () => {
      const { engine, record } = openPeerMirror(b.root, ta.localId(), 'laptop');
      const tb = await transport({ onlyFrom: ta.localId() });
      await tb.connectToPeer(ta.ticket(), ta.localId());
      const peer = new TrellisVcsSyncPeer({ peerId: tb.localId(), engine, transport: tb });
      const res = await peer.pullPaginated(ta.localId(), { afterHash: record.cursor, timeoutMs: 10_000 });
      savePeerMirror(b.root, { ...record, cursor: res.pull.remoteHeadHash });
      return { res, engine };
    };

    const first = await pull();
    expect([first.res.applied, first.res.rejected]).toEqual([a.engine.getOpCount(), 0]);
    expect(titles(first.engine)).toEqual([`${id} made on a`]);

    // The next pull takes only what is new.
    await a.engine.createIssue('second');
    const second = await pull();
    expect(second.res.pull.opsReceived).toBeLessThan(a.engine.getOpCount());
    expect(titles(second.engine)).toHaveLength(2);

    const reopened = new TrellisVcsEngine({ rootPath: b.root });
    reopened.open();
    expect(titles(reopened)).toEqual([`${id} made on b`]);
    expect(reopened.getOps().map((op) => op.hash)).toEqual(before);
  }, 30_000);

  test('a serving machine takes no ops', async () => {
    const dir = scratch();
    const [a, b] = [await store(dir, 'a'), await store(dir, 'b')];
    const [ta, tb] = [await transport(), await transport()];
    new TrellisVcsSyncPeer({ peerId: ta.localId(), engine: a.engine, transport: ta, readOnly: true });
    const nacked = new Promise<string>((resolve) => {
      new TrellisVcsSyncPeer({
        peerId: tb.localId(), engine: b.engine, transport: tb,
        onRemoteNack: (nack) => resolve(nack.reason),
      });
    });
    const before = a.engine.getOpCount();
    await tb.connectToPeer(ta.ticket(), ta.localId());
    await tb.send(ta.localId(), { version: 1, type: 'ops', peerId: tb.localId(), ops: b.engine.getOps() } as never);
    expect(await nacked).toBe('unauthorized');
    expect(a.engine.getOpCount()).toBe(before);
  }, 30_000);

  test('a pull hears only the machine it called', async () => {
    const [called, other] = [await transport(), await transport()];
    const puller = await transport({ onlyFrom: called.localId() });
    const heard: string[] = [];
    puller.onMessage((msg) => { heard.push(msg.peerId); });
    const say = async (t: IrohSyncTransport, as: string) => {
      await t.connectToPeer(puller.ticket(), puller.localId());
      await t.send(puller.localId(), { version: 1, type: 'ack', peerId: as, integrated: [] } as never).catch(() => {});
    };
    await say(other, called.localId()); // claims to be the called machine
    await say(called, 'the real one');
    for (let i = 0; i < 100 && heard.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(heard).toEqual(['the real one']);
  }, 30_000);
});

describe('the copy', () => {
  test('refuses local changes', async () => {
    const { root } = await store(scratch(), 'b');
    const { engine } = openPeerMirror(root, ID);
    await expect(engine.createIssue('mine')).rejects.toThrow('read-only copy');
    expect(engine.getOpCount()).toBe(0);
  });

  test('is found by name or id, and one name means one machine', async () => {
    const { root } = await store(scratch(), 'b');
    openPeerMirror(root, ID, 'laptop');
    openPeerMirror(root, 'b'.repeat(64));
    expect(listPeerMirrors(root).map((m) => m.name)).toEqual(['bbbbbbbb', 'laptop']);
    expect(findPeerMirror(root, 'laptop').endpointId).toBe(ID);
    expect(findPeerMirror(root, 'aaaa').name).toBe('laptop');
    expect(() => findPeerMirror(root, 'nope')).toThrow('No copy of');
    expect(() => openPeerMirror(root, 'b'.repeat(64), 'laptop')).toThrow('already called');
    expect(() => openPeerMirror(root, '../../elsewhere')).toThrow('Not an endpoint id');
  });
});

describe('the wire key', () => {
  test('stays the same per store, differs per machine, and is readable only by its owner', () => {
    const [dir, home1, home2] = [scratch(), scratch(), scratch()];
    const key = wireSecretKey(dir, home1);
    expect(key).toHaveLength(32);
    expect(wireSecretKey(dir, home1)).toEqual(key);
    expect(wireSecretKey(dir, home2)).not.toEqual(key); // same path, other machine
    const keys = join(home1, '.trellis', 'wire-keys');
    const [file, ...rest] = readdirSync(keys);
    expect(rest).toEqual([]);
    expect(statSync(join(keys, file!)).mode & 0o777).toBe(0o600);
    writeFileSync(join(keys, file!), 'damaged');
    expect(() => wireSecretKey(dir, home1)).toThrow('damaged');
    expect(existsSync(join(dir, '.trellis'))).toBe(false);
  });
});
