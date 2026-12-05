import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import { tryAcquireCatchUpLock, catchUpLockPath } from '../../src/vcs/catchup-lock.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'trellis-catchup-lock-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeRecord(record: unknown): void {
  mkdirSync(join(dir, 'locks'), { recursive: true });
  writeFileSync(catchUpLockPath(dir), typeof record === 'string' ? record : JSON.stringify(record));
}

function deadPid(): number {
  // A pid that existed and has exited: spawn and wait for a short child.
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf-8',
  });
  return Number(r.stdout);
}

describe('catch-up lock', () => {
  test('second acquire while held returns null; release frees it', () => {
    const release = tryAcquireCatchUpLock(dir);
    expect(release).toBeTypeOf('function');
    expect(tryAcquireCatchUpLock(dir)).toBeNull();
    release!();
    expect(existsSync(catchUpLockPath(dir))).toBe(false);
    const again = tryAcquireCatchUpLock(dir);
    expect(again).toBeTypeOf('function');
    again!();
  });

  test('takes over a lock whose pid is dead', () => {
    writeRecord({ pid: deadPid(), acquiredAt: new Date().toISOString() });
    const release = tryAcquireCatchUpLock(dir);
    expect(release).toBeTypeOf('function');
    expect(JSON.parse(readFileSync(catchUpLockPath(dir), 'utf-8')).pid).toBe(process.pid);
    release!();
  });

  test('takes over a lock older than staleMs even if the pid is alive', () => {
    writeRecord({ pid: process.ppid, acquiredAt: new Date(Date.now() - 60_000).toISOString() });
    expect(tryAcquireCatchUpLock(dir, { staleMs: 1_000 })).toBeTypeOf('function');
  });

  test('respects a fresh lock held by a live process', () => {
    writeRecord({ pid: process.ppid, acquiredAt: new Date().toISOString() });
    expect(tryAcquireCatchUpLock(dir)).toBeNull();
  });

  test('takes over an unreadable (half-written) lock', () => {
    writeRecord('');
    expect(tryAcquireCatchUpLock(dir)).toBeTypeOf('function');
  });

  test('release does not remove a lock another process now owns', () => {
    const release = tryAcquireCatchUpLock(dir)!;
    writeRecord({ pid: process.ppid, acquiredAt: new Date().toISOString() });
    release();
    expect(existsSync(catchUpLockPath(dir))).toBe(true);
  });
});
