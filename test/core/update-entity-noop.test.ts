import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TrellisKernel } from '../../src/core/kernel/trellis-kernel.js';
import { SqliteKernelBackend } from '../../src/core/persist/sqlite-backend.js';

describe('updateEntity with unchanged values (TRL-216)', () => {
  let dir: string;
  let kernel: TrellisKernel;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'noop-'));
    kernel = new TrellisKernel({
      backend: new SqliteKernelBackend(join(dir, 'db.sqlite')),
      agentId: 'test',
      snapshotThreshold: 0,
    });
    kernel.boot();
    await kernel.createEntity('n:1', 'Note', { title: 'a', tags: ['x'] as any, size: 1 });
    await kernel.updateEntity('n:1', { title: 'b' });
  });

  afterEach(() => {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const stamp = () => kernel.getEntity('n:1')!.facts.find((f) => f.a === 'updatedAt')!.v;
  const ops = () => kernel.readAllOps().length;

  it('appends no op and keeps updatedAt', async () => {
    const before = { ops: ops(), at: stamp() };
    const res = await kernel.updateEntity('n:1', { title: 'b', tags: ['x'] as any, size: 1 });
    expect(ops()).toBe(before.ops);
    expect(stamp()).toBe(before.at);
    expect(res.factsDelta).toEqual({ added: 0, deleted: 0 });
  });

  it('writes only the changed attribute and updatedAt', async () => {
    const res = await kernel.updateEntity('n:1', { title: 'b', size: 2 });
    expect(res.op.facts!.map((f) => f.a).sort()).toEqual(['size', 'updatedAt']);
  });

  it('treats a type change as a change', async () => {
    const before = ops();
    await kernel.updateEntity('n:1', { size: '1' });
    expect(ops()).toBe(before + 1);
  });
});
