/**
 * `integrateOps` journals and snapshots once per run of ops instead of once per
 * op (TRL-399). These pin the cost, and the state a run must leave behind.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { TrellisVcsEngine } from '../../src/engine.js';
import {
  integrationSnapshotPath,
  loadPersistedSnapshot,
} from '../../src/vcs/integration-snapshot.js';
import { JsonOpLog } from '../../src/vcs/op-log.js';
import { createVcsOp } from '../../src/vcs/ops.js';
import type { VcsOp } from '../../src/vcs/types.js';

describe('integrateOps batching', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'trellis-integrate-batch-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const opsPath = (dir: string) => join(dir, '.trellis', 'ops.json');
  const lineCount = (path: string) =>
    readFileSync(path, 'utf-8').split('\n').filter((l) => l.trim()).length;

  async function repo(name: string): Promise<{ dir: string; engine: TrellisVcsEngine }> {
    const dir = join(root, name);
    mkdirSync(dir);
    const engine = new TrellisVcsEngine({ rootPath: dir, agentId: `agent:${name}` });
    await engine.initRepo();
    engine.setCheckpointThreshold(0);
    return { dir, engine };
  }

  async function chain(count: number): Promise<VcsOp[]> {
    const ops: VcsOp[] = [];
    for (let i = 0; i < count; i++) {
      ops.push(
        await createVcsOp('vcs:decisionRecord', {
          agentId: 'agent:peer',
          previousHash: ops[ops.length - 1]?.hash,
          vcs: { decisionId: `DEC-peer-${i}`, decisionContext: `peer ${i}` },
        }),
      );
    }
    return ops;
  }

  const factKeys = (engine: TrellisVcsEngine) =>
    engine
      .getStore()
      .snapshot()
      .facts.map((f) => JSON.stringify([f.e, f.a, f.v]))
      .sort();

  /** The store a cold process would build from the journal alone. */
  function replayed(dir: string): TrellisVcsEngine {
    process.env.TRELLIS_NO_SNAPSHOT = '1';
    try {
      const engine = new TrellisVcsEngine({ rootPath: dir });
      engine.open();
      return engine;
    } finally {
      delete process.env.TRELLIS_NO_SNAPSHOT;
    }
  }

  test('a page costs one journal write and leaves the store a replay would build', async () => {
    const { dir, engine } = await repo('a');
    const before = lineCount(opsPath(dir));
    const ops = await chain(40);

    const result = await engine.integrateOps(ops);
    expect(result).toMatchObject({ applied: 40, skipped: 0, rejected: [] });
    expect(result.unattributed).toHaveLength(40);

    expect(lineCount(opsPath(dir))).toBe(before + 40);
    // The backup is taken before each write, so it lags by exactly one write.
    expect(lineCount(`${opsPath(dir)}.bak`)).toBe(before);

    const persisted = loadPersistedSnapshot(integrationSnapshotPath(join(dir, '.trellis')));
    expect(persisted?.tailHash).toBe(ops[39]!.hash);
    expect(factKeys(engine)).toEqual(factKeys(replayed(dir)));
  });

  test('ops another process appended meanwhile are kept, in the store and the snapshot', async () => {
    const { dir, engine } = await repo('a');
    const other = new TrellisVcsEngine({ rootPath: dir, agentId: 'agent:other' });
    other.open();
    other.setCheckpointThreshold(0);
    await other.recordDecision({ toolName: 'test.other', context: 'other process' });

    await engine.integrateOps(await chain(10));

    expect(engine.queryDecisions()).toHaveLength(11);
    expect(factKeys(engine)).toEqual(factKeys(replayed(dir)));
    const warm = new TrellisVcsEngine({ rootPath: dir });
    warm.open();
    expect(warm.queryDecisions()).toHaveLength(11);
  });

  test('a local write during a pull does not leave a snapshot ahead of the journal', async () => {
    const { dir, engine } = await repo('a');
    const ops = await chain(30);

    await Promise.all([
      engine.integrateOps(ops),
      engine.recordDecision({ toolName: 'test.local', context: 'local 1' }),
      engine.recordDecision({ toolName: 'test.local', context: 'local 2' }),
    ]);

    expect(engine.queryDecisions()).toHaveLength(32);
    expect(factKeys(engine)).toEqual(factKeys(replayed(dir)));
  });

  test('when the journal write fails the ops are rejected, not kept in memory', async () => {
    const { dir, engine } = await repo('a');
    const ops = await chain(5);
    const clean = factKeys(engine);

    const log = (engine as unknown as { opLog: JsonOpLog }).opLog;
    log.appendMany = () => {
      throw new Error('ENOSPC: no space left on device');
    };
    const failed = await engine.integrateOps(ops);
    delete (log as { appendMany?: unknown }).appendMany; // back to the prototype's

    expect(failed.applied).toBe(0);
    expect(failed.rejected.map((r) => r.reason)).toEqual(Array(5).fill('apply-failed'));
    expect(failed.rejected[0]!.message).toContain('ENOSPC');
    expect(factKeys(engine)).toEqual(clean);

    // Nothing remembers the failed attempt, so pulling again works.
    expect(await engine.integrateOps(ops)).toMatchObject({ applied: 5, rejected: [] });
    expect(factKeys(engine)).toEqual(factKeys(replayed(dir)));
  });

  test('appendMany keeps order and drops ops already in the journal or repeated', async () => {
    const path = join(root, 'ops.json');
    const [a, b, c] = (await chain(3)) as [VcsOp, VcsOp, VcsOp];
    const log = new JsonOpLog(path);
    log.load();

    log.appendMany([]);
    expect(existsSync(path)).toBe(false);

    log.append(a);
    log.appendMany([a, b, b, c]);
    expect(log.readAll().map((op) => op.hash)).toEqual([a.hash, b.hash, c.hash]);

    const reloaded = new JsonOpLog(path);
    reloaded.load();
    expect(reloaded.readAll()).toEqual([a, b, c]);
  });
});
