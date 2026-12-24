import { test, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { catchUpLockPath } from '../../src/vcs/catchup-lock.js';


/**
 * A home directory beside the test repo. HOME must not be the repo itself:
 * `trellis init` refuses to initialize $HOME (6ba3051).
 */
function testHome(dir: string): string {
  const home = `${dir}-home`;
  mkdirSync(home, { recursive: true });
  return home;
}

/**
 * `trellis git journal catch-up` is spawned detached by agent hooks after every
 * tool call. It must exit on its own, skip while another catch-up holds the
 * repo, and stop at --deadline: before this, each spawn lingered for hours.
 * Runs the real CLI (`bun` under bun, `npx tsx` under node; slow).
 */
const CLI_TIMEOUT_MS = 120_000;
const __dirname = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(__dirname, '../..');
const cliPath = join(repoRoot, 'src/cli/index.ts');
const isBun = typeof (process.versions as { bun?: string }).bun === 'string';

let testDir: string;

function runCli(args: string[]): { stdout: string; stderr: string; code: number | null } {
  const [bin, pre] = isBun ? [process.execPath, [cliPath]] : ['npx', ['tsx', cliPath]];
  const r = spawnSync(bin, [...pre, ...args, '-p', testDir], {
    cwd: repoRoot,
    env: { ...process.env, HOME: testHome(testDir), NO_COLOR: '1', TRELLIS_LANE_ID: '', TRELLIS_SESSION: '' },
    encoding: 'utf-8',
    // A catch-up that never exits fails here instead of hanging the suite.
    timeout: 60_000,
  });
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', code: r.status };
}

function lastJson(stdout: string): Record<string, unknown> {
  const line = stdout.trim().split('\n').pop() ?? '';
  return JSON.parse(line);
}

beforeAll(() => {
  testDir = join(tmpdir(), `trellis-catchup-cli-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testDir, { recursive: true });
  expect(runCli(['init', '--no-interactive']).code).toBe(0);
  writeFileSync(join(testDir, 'note.md'), '# drift\n');
}, CLI_TIMEOUT_MS);

afterAll(() => {
  rmSync(testDir, { recursive: true, force: true });
  rmSync(`${testDir}-home`, { recursive: true, force: true });
});

test('catch-up runs, exits by itself, and releases its lock', () => {
  const r = runCli(['git', 'journal', 'catch-up', '--json']);
  expect(r.code, r.stderr).toBe(0);
  expect(lastJson(r.stdout)).toHaveProperty('journaled');
  expect(existsSync(catchUpLockPath(join(testDir, '.trellis')))).toBe(false);
}, CLI_TIMEOUT_MS);

test('catch-up skips while another live catch-up holds the repo', () => {
  const lock = catchUpLockPath(join(testDir, '.trellis'));
  mkdirSync(join(testDir, '.trellis', 'locks'), { recursive: true });
  // process.pid is alive for the whole test: the CLI must treat the lock as held.
  writeFileSync(lock, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }));
  try {
    const r = runCli(['git', 'journal', 'catch-up', '--json']);
    expect(r.code, r.stderr).toBe(0);
    expect(lastJson(r.stdout)).toEqual({ skipped: 'busy' });
    expect(existsSync(lock)).toBe(true);
  } finally {
    rmSync(lock, { force: true });
  }
}, CLI_TIMEOUT_MS);

test('catch-up rejects an invalid --deadline', () => {
  const r = runCli(['git', 'journal', 'catch-up', '--json', '--deadline', 'soon']);
  expect(r.code).toBe(1);
  expect(existsSync(catchUpLockPath(join(testDir, '.trellis')))).toBe(false);
}, CLI_TIMEOUT_MS);

test('catch-up stops at --deadline with exit 2', () => {
  // 1ms always fires before the scan finishes its first await.
  const r = runCli(['git', 'journal', 'catch-up', '--json', '--deadline', '1']);
  expect(r.code, r.stderr).toBe(2);
  expect(lastJson(r.stdout)).toEqual({ aborted: 'deadline', deadlineMs: 1 });
  expect(existsSync(catchUpLockPath(join(testDir, '.trellis')))).toBe(false);
}, CLI_TIMEOUT_MS);
