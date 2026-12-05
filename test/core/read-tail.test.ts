/**
 * Parity: `readTail(n)` and `kernel.recentOps(n)` must return exactly what
 * `readAll().slice(-n)` does, on every backend. Backends whose driver is not
 * available in the current runtime are skipped (bun:sqlite needs `bun test`).
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { TrellisKernel } from '../../src/core/kernel/trellis-kernel.js';
import type { KernelBackend } from '../../src/core/persist/backend.js';
import { BetterSqliteKernelBackend } from '../../src/core/persist/better-sqlite-backend.js';
import { SqliteKernelBackend } from '../../src/core/persist/sqlite-backend.js';
import { SqlJsKernelBackend } from '../../src/core/persist/sqljs-backend.js';

function canLoad(open: () => { close?(): void }): boolean {
  try {
    open().close?.();
    return true;
  } catch {
    return false;
  }
}

function hasBunSqlite(): boolean {
  try {
    createRequire(import.meta.url)('bun:sqlite');
    return true;
  } catch {
    return false;
  }
}

const backends: Array<[string, boolean, () => Promise<KernelBackend>]> = [
  ['sql.js', true, () => SqlJsKernelBackend.create({ dbPath: ':memory:' })],
  ['bun:sqlite', hasBunSqlite(), async () => new SqliteKernelBackend(':memory:')],
  [
    'better-sqlite3',
    canLoad(() => new BetterSqliteKernelBackend(':memory:')),
    async () => new BetterSqliteKernelBackend(':memory:'),
  ],
];

for (const [name, available, create] of backends) {
  describe.skipIf(!available)(`readTail parity: ${name}`, () => {
    it('matches the end of the full log', async () => {
      const backend = await create();
      const kernel = new TrellisKernel({
        backend,
        agentId: 'test-agent',
        snapshotThreshold: 0,
      });
      kernel.boot();
      expect(kernel.recentOps(5)).toEqual([]);

      for (let i = 0; i < 8; i++) {
        await kernel.createEntity(`note:${i}`, 'Note', { title: `n${i}` });
      }
      const all = kernel.readAllOps();
      expect(all.length).toBeGreaterThanOrEqual(8);
      expect(kernel.opCount()).toBe(all.length);
      for (const n of [1, 3, all.length, all.length + 10]) {
        expect(backend.readTail!(n)).toEqual(all.slice(-n));
        expect(kernel.recentOps(n)).toEqual(all.slice(-n));
      }
      expect(kernel.recentOps(0)).toEqual([]);
      kernel.close();
    });

    it('falls back to readAll when the backend has no readTail', async () => {
      const backend = await create();
      (backend as { readTail?: unknown }).readTail = undefined;
      const kernel = new TrellisKernel({
        backend,
        agentId: 'test-agent',
        snapshotThreshold: 0,
      });
      kernel.boot();
      await kernel.createEntity('note:1', 'Note', { title: 'a' });
      await kernel.createEntity('note:2', 'Note', { title: 'b' });
      expect(kernel.recentOps(1)).toEqual(kernel.readAllOps().slice(-1));
      kernel.close();
    });
  });
}
