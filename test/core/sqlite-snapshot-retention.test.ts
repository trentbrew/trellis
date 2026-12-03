/**
 * Snapshot retention contract for SqliteKernelBackend (d840d47).
 *
 * CONTRACT: `saveSnapshot()` keeps only the newest 2 rows, and the insert+prune
 * are one transaction. This is the durable-disk half of the hub memory fix — if
 * it regresses, `default.sqlite` grows ~29 MB per checkpoint again (it reached
 * 2.26 GB / 104 rows before the fix).
 *
 * Only `SqliteKernelBackend` (Bun's `bun:sqlite`) prunes.
 * `BetterSqliteKernelBackend` is a separate class and still appends forever —
 * see test/core/sqlite-backend.test.ts, which covers it and deliberately does
 * NOT assert retention.
 *
 * Runs under `bun test`; skipped under Node/vitest, where `bun:sqlite` is absent.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SqliteKernelBackend } from '../../src/core/persist/sqlite-backend.js';

function hasBunSqlite(): boolean {
  try {
    createRequire(import.meta.url)('bun:sqlite');
    return true;
  } catch {
    return false;
  }
}

const available = hasBunSqlite();

describe.skipIf(!available)('SqliteKernelBackend snapshot retention', () => {
  let dir: string;
  let backend: SqliteKernelBackend;
  let dbPath: string;

  const snapshotRows = (): { id: number; last_op_hash: string }[] => {
    const req = createRequire(import.meta.url);
    const { Database } = req('bun:sqlite');
    const db = new Database(dbPath, { readonly: true });
    try {
      return db
        .query('SELECT id, last_op_hash FROM snapshots ORDER BY id DESC')
        .all() as { id: number; last_op_hash: string }[];
    } finally {
      db.close();
    }
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), `trellis-retention-${process.pid}-`));
    dbPath = join(dir, 'test.db');
    backend = new SqliteKernelBackend(dbPath);
    backend.init();
  });

  afterEach(() => {
    backend.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps only the newest two snapshots', () => {
    const data = { facts: [{ e: 'e', a: 'n', v: 1 }], links: [], catalog: [] };
    for (let i = 1; i <= 5; i++) backend.saveSnapshot(`op:${i}`, data);

    const rows = snapshotRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.last_op_hash)).toEqual(['op:5', 'op:4']);
  });

  it('always serves the newest snapshot', () => {
    const data = { facts: [{ e: 'e', a: 'n', v: 'newest' }], links: [], catalog: [] };
    backend.saveSnapshot('op:1', { facts: [], links: [], catalog: [] });
    backend.saveSnapshot('op:2', data);

    const loaded = backend.loadLatestSnapshot();
    expect(loaded?.lastOpHash).toBe('op:2');
    expect(loaded?.data.facts[0].v).toBe('newest');
  });

  it('does not accumulate rows across repeated checkpoints', () => {
    const data = { facts: [], links: [], catalog: [] };
    for (let i = 0; i < 25; i++) backend.saveSnapshot(`op:${i}`, data);
    expect(snapshotRows()).toHaveLength(2);
  });
});
