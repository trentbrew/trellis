/**
 * Single-flight lock for `trellis git journal catch-up` — one scan per repo.
 *
 * Agent hooks spawn a catch-up after every tool call. Without this lock a busy
 * session stacks dozens of full working-tree scans on top of each other. The
 * lock is taken with an exclusive create (`wx`), so two spawns racing in the
 * same millisecond cannot both win; a lock whose pid is dead or that is older
 * than `staleMs` is taken over.
 */

import { mkdirSync, openSync, readFileSync, unlinkSync, writeSync, closeSync } from 'fs';
import { join } from 'path';

export interface CatchUpLockRecord {
  pid: number;
  acquiredAt: string;
}

/** Longer than any sane deadline; covers pid reuse after a crash. */
const DEFAULT_STALE_MS = 10 * 60 * 1000;

export function catchUpLockPath(trellisDir: string): string {
  return join(trellisDir, 'locks', 'catchup.lock');
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function readRecord(path: string): CatchUpLockRecord | null {
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as CatchUpLockRecord;
  } catch {
    return null;
  }
}

function isStale(record: CatchUpLockRecord | null, staleMs: number): boolean {
  // Unreadable or half-written record: the writer died between create and write.
  if (!record || typeof record.pid !== 'number') return true;
  const age = Date.now() - new Date(record.acquiredAt).getTime();
  if (!(age <= staleMs)) return true;
  return !isProcessAlive(record.pid);
}

function tryCreate(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return false;
    throw err;
  }
  const record: CatchUpLockRecord = { pid: process.pid, acquiredAt: new Date().toISOString() };
  try {
    writeSync(fd, JSON.stringify(record) + '\n');
  } finally {
    closeSync(fd);
  }
  return true;
}

/**
 * Try to take the repo's catch-up lock. Returns a release function, or null
 * when another live catch-up holds it.
 */
export function tryAcquireCatchUpLock(
  trellisDir: string,
  opts?: { staleMs?: number },
): (() => void) | null {
  const staleMs = opts?.staleMs ?? DEFAULT_STALE_MS;
  mkdirSync(join(trellisDir, 'locks'), { recursive: true });
  const path = catchUpLockPath(trellisDir);

  if (!tryCreate(path)) {
    const seen = readRecord(path);
    if (!isStale(seen, staleMs)) return null;
    // Only remove the record we judged stale. If another process already took
    // it over, leave theirs alone. (A narrow read-then-unlink window remains;
    // it needs a crash plus a same-instant race and costs one extra scan.)
    const now = readRecord(path);
    if (JSON.stringify(now) === JSON.stringify(seen)) {
      try {
        unlinkSync(path);
      } catch {
        // Already gone.
      }
    }
    if (!tryCreate(path)) return null;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const record = readRecord(path);
    if (record?.pid === process.pid) {
      try {
        unlinkSync(path);
      } catch {
        // Already gone.
      }
    }
  };
}
