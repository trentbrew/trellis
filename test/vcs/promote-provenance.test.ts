/**
 * A promoted op carries what its rechain replaced (ADR 0071), so the author's
 * signed original can be rebuilt after the lane journal is gone.
 */
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TrellisVcsEngine } from '../../src/engine.js';
import { createIdentity } from '../../src/identity/identity.js';
import { signOp, verifyOp } from '../../src/identity/signing-middleware.js';
import { rechainOpForIntegration, sourceOpOf } from '../../src/vcs/lane-promote.js';
import { createVcsOp, createVcsOpV2, verifyVcsOpHash } from '../../src/vcs/ops.js';
import type { VcsOp } from '../../src/vcs/types.js';

const read = (path: string): VcsOp[] =>
  readFileSync(path, 'utf-8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

/** Through JSON, as every journal and peer sees it. */
const stored = (op: VcsOp): VcsOp => JSON.parse(JSON.stringify(op));

const author = createIdentity({ displayName: 'Author' });
const promoter = createIdentity({ displayName: 'Promoter' });
const material = (who: typeof author) => ({
  privateKey: who.privateKey,
  identityEntityId: who.entityId,
  signedWith: 'root',
});

describe('promoted ops keep their source op', () => {
  const originalHome = process.env.HOME;
  let root: string;
  let home: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'trellis-promote-provenance-'));
    // Hermetic HOME: no identity leaks in from the developer machine.
    home = mkdtempSync(join(tmpdir(), 'trellis-promote-provenance-home-'));
    process.env.HOME = home;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  async function promoteLaneWork(signed: boolean) {
    const writer = new TrellisVcsEngine({
      rootPath: root,
      ...(signed && { signingMaterial: material(author) }),
    });
    await writer.initRepo();
    writer.setCheckpointThreshold(0);
    const lane = await writer.createLane();
    await writer.enterLane(lane.id);
    await writer.createStoreEntity('note:1', 'Note', { text: 'one' });
    await writer.createStoreEntity('note:2', 'Note', { text: 'two' });
    await writer.leaveLane();
    const laneDir = join(root, '.trellis', 'lanes', lane.id);
    const originals = read(join(laneDir, 'ops.json'));

    const integrator = new TrellisVcsEngine({
      rootPath: root,
      ...(signed && { signingMaterial: material(promoter) }),
    });
    integrator.open();
    integrator.setCheckpointThreshold(0);
    expect((await integrator.promoteLane(lane.id)).promoted).toBe(true);

    renameSync(laneDir, join(home, 'lane-journal-gone'));
    const journal = read(join(root, '.trellis', 'ops.json'));
    return { originals, journal, promoted: journal.filter((op) => op.vcs?.promotedFrom) };
  }

  test("the author's signed op is rebuilt exactly once the lane journal is gone", async () => {
    const { originals, journal, promoted } = await promoteLaneWork(true);

    expect(originals.length).toBeGreaterThan(1);
    expect(promoted.map(sourceOpOf)).toEqual(originals);
    for (const op of promoted) {
      const source = sourceOpOf(op)!;
      expect(await verifyVcsOpHash(source)).toBe(true);
      expect(await verifyOp(source, author.publicKey)).toBe(true);
      expect(await verifyOp(source, promoter.publicKey)).toBe(false);
      // The promoted op itself is the promoter's, and covers the provenance.
      expect(op.vcs!.signedBy).toBe(promoter.entityId);
      expect(await verifyOp(op, promoter.publicKey)).toBe(true);
      expect(await verifyVcsOpHash(op)).toBe(true);
    }
    for (let i = 1; i < journal.length; i++) {
      expect(journal[i]!.previousHash).toBe(journal[i - 1]!.hash);
    }
  });

  test('an unsigned repo keeps the original hash and time', async () => {
    const { originals, promoted } = await promoteLaneWork(false);
    expect(originals.length).toBeGreaterThan(1);
    expect(promoted.map(sourceOpOf)).toEqual(originals);
    expect(sourceOpOf(promoted[0]!)!.vcs).not.toHaveProperty('signature');
  });
});

describe('sourceOpOf', () => {
  const fact = { facts: [{ e: 'note:1', a: 'text', v: 'x' }] } as never;

  async function promotedOp() {
    const source = await createVcsOp('vcs:storeAssert', {
      agentId: 'agent:a',
      previousHash: 'trellis:op:parent',
      vcs: fact,
    });
    await signOp(source, author.privateKey, author.entityId);
    return { source, op: await rechainOpForIntegration(source, 'trellis:op:tail') };
  }

  test('changing the provenance is caught', async () => {
    const { op } = await promotedOp();
    const forged = stored(op);
    forged.vcs!.promotedFrom!.timestamp = '2020-01-01T00:00:00.000Z';
    expect(await verifyVcsOpHash(forged)).toBe(false);
    expect(await verifyVcsOpHash(sourceOpOf(forged)!)).toBe(false);
    expect(await verifyOp(sourceOpOf(forged)!, author.publicKey)).toBe(false);
  });

  test('a promoter cannot change the content under the author signature', async () => {
    const { op } = await promotedOp();
    const altered = await createVcsOp('vcs:storeAssert', {
      agentId: op.agentId,
      previousHash: op.previousHash,
      vcs: { facts: [{ e: 'note:1', a: 'text', v: 'altered' }], promotedFrom: op.vcs!.promotedFrom } as never,
    });
    await signOp(altered, promoter.privateKey, promoter.entityId);
    expect(await verifyOp(altered, promoter.publicKey)).toBe(true);
    expect(await verifyOp(sourceOpOf(altered)!, author.publicKey)).toBe(false);
  });

  test('keys added at promote are not taken for source keys', async () => {
    const { source, op } = await promotedOp();
    const enriched = stored({ ...op, vcs: { ...op.vcs, fileEntityId: 'file:f_new' } });
    expect(sourceOpOf(enriched)).toEqual(stored(source));
  });

  test('a v2 source with parents is rebuilt', async () => {
    const source = await createVcsOpV2('vcs:storeAssert', {
      agentId: 'agent:a',
      parents: ['trellis:op:p1', 'trellis:op:p2'],
      vcs: fact,
    });
    await signOp(source, author.privateKey, author.entityId);
    const back = sourceOpOf(stored(await rechainOpForIntegration(source, 'trellis:op:tail')))!;
    expect(back).toEqual(stored(source));
    expect(await verifyVcsOpHash(back)).toBe(true);
  });

  test('an op that was not promoted has none', async () => {
    const op = await createVcsOp('vcs:storeAssert', { agentId: 'agent:a', vcs: fact });
    expect(sourceOpOf(op)).toBeUndefined();
  });
});
