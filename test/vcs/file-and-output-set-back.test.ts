/** File and criterion readings hold the value written last, like issue fields (#39). */
import { describe, expect, test } from 'vitest';
import { EAVStore } from '../../src/core/store/eav-store.js';
import { applyDecomposed, decompose } from '../../src/vcs/decompose.js';
import { createVcsOp } from '../../src/vcs/ops.js';
import type { VcsOpKind, VcsPayload } from '../../src/vcs/types.js';

async function fold(...ops: Array<[VcsOpKind, VcsPayload]>) {
  const store = new EAVStore();
  for (const [kind, vcs] of ops) {
    applyDecomposed(store, decompose(await createVcsOp(kind, { agentId: 'agent:a', vcs })));
  }
  return (e: string, a: string) =>
    store.getFactsByEntity(e).filter((f) => f.a === a).map((f) => f.v);
}

describe('files', () => {
  const file = { filePath: 'a.ts', fileEntityId: 'file:f_a', dirEntityId: 'dir:d_root' };
  const other = { filePath: 'b.ts', fileEntityId: 'file:f_b', dirEntityId: 'dir:d_root' };

  test('a file that returns to an earlier size and content reads as it is now', async () => {
    const read = await fold(
      ['vcs:fileAdd', { ...file, contentHash: 'h1', size: 10 }],
      ['vcs:fileAdd', { ...other, contentHash: 'h1', size: 10 }],
      ['vcs:fileModify', { ...file, contentHash: 'h2', oldContentHash: 'h1', size: 20 }],
      ['vcs:fileModify', { ...file, contentHash: 'h1', oldContentHash: 'h2', size: 10 }],
    );
    expect(read('file:f_a', 'size')).toEqual([10]);
    expect(read('file:f_a', 'contentHash')).toEqual(['h1']);
    expect(read('file:f_a', 'lastModified')).toHaveLength(1);
    expect(read('file:f_b', 'size')).toEqual([10]);
  });

  test('a modify that read a stale hash still leaves one hash', async () => {
    const read = await fold(
      ['vcs:fileAdd', { ...file, contentHash: 'h1', size: 1 }],
      ['vcs:fileModify', { ...file, contentHash: 'h2', oldContentHash: 'h1', size: 2 }],
      // Another process forked from h1 and never saw h2.
      ['vcs:fileModify', { ...file, contentHash: 'h3', oldContentHash: 'h1', size: 3 }],
    );
    expect(read('file:f_a', 'contentHash')).toEqual(['h3']);
  });

  test('re-adding a known file replaces its metadata and keeps its identity', async () => {
    const read = await fold(
      ['vcs:fileAdd', { ...file, contentHash: 'h1', size: 1, language: 'ts' }],
      ['vcs:fileAdd', { ...file, contentHash: 'h2', size: 2 }],
    );
    expect(read('file:f_a', 'contentHash')).toEqual(['h2']);
    expect(read('file:f_a', 'size')).toEqual([2]);
    expect(read('file:f_a', 'language')).toEqual(['ts']);
    expect(read('file:f_a', 'path')).toEqual(['a.ts']);
  });
});

describe('criteria', () => {
  const run = (criterionStatus: 'passed' | 'failed', criterionOutput?: string): [VcsOpKind, VcsPayload] => [
    'vcs:criterionUpdate',
    { criterionId: 'criterion:1', criterionStatus, ...(criterionOutput !== undefined && { criterionOutput }) },
  ];

  test('output that repeats an earlier run is the current output', async () => {
    const read = await fold(run('passed', 'ok'), run('failed', 'boom'), run('passed', 'ok'));
    expect(read('criterion:1', 'lastOutput')).toEqual(['ok']);
    expect(read('criterion:1', 'lastRunAt')).toHaveLength(1);
  });

  test('a run that prints nothing does not keep the last failure', async () => {
    const read = await fold(run('failed', 'boom'), run('passed', ''));
    expect(read('criterion:1', 'lastOutput')).toEqual(['']);
  });

  test('a status set by hand, with no output, leaves the output alone', async () => {
    const read = await fold(run('failed', 'boom'), run('passed'));
    expect(read('criterion:1', 'lastOutput')).toEqual(['boom']);
  });
});
