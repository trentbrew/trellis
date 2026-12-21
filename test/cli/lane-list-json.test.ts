import { test, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';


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
 * TRL-79: `trellis lane list --json` is the agent contract a lane ownership
 * view (turtle-graphd's work source) reads lanes through, instead of
 * .trellis kernel files. Runs the real CLI: `bun` when the suite runs under
 * bun, `npx tsx` under vitest/node (slow: it compiles TS first).
 */
const CLI_TIMEOUT_MS = 120_000;
const __dirname = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(__dirname, '../..');
const cliPath = join(repoRoot, 'src/cli/index.ts');
const isBun = typeof (process.versions as { bun?: string }).bun === 'string';

let testDir: string;

function runCli(args: string[]): { stdout: string; stderr: string; code: number } {
  const [bin, pre] = isBun ? [process.execPath, [cliPath]] : ['npx', ['tsx', cliPath]];
  const r = spawnSync(bin, [...pre, ...args, '-p', testDir], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: testHome(testDir),
      NO_COLOR: '1',
      TRELLIS_LANE_ID: '',
      TRELLIS_SESSION: '',
    },
    encoding: 'utf-8',
  });
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', code: r.status ?? 1 };
}

function createLane(args: string[]): string {
  const r = runCli(['lane', 'create', ...args]);
  expect(r.code, r.stderr).toBe(0);
  const id = r.stdout.match(/Lane created: (\S+)/)?.[1];
  expect(id).toBeTruthy();
  return id!;
}

type LaneJson = Record<string, unknown> & { id: string };
let bound: string;
let unbound: string;
let dropped: string;

beforeAll(() => {
  testDir = join(tmpdir(), `trellis-lane-json-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testDir, { recursive: true });
  expect(runCli(['init', '--no-interactive']).code).toBe(0);
  bound = createLane(['--issue', 'issue:TRL-7', '--session', 'claude:7649b1bb-c956-455a-9093-600148fdb7c0', '--to', 'main']);
  unbound = createLane(['--session', 'ses_dd62aa8c0001']);
  dropped = createLane([]);
  const drop = runCli(['lane', 'drop', dropped, '--confirm-destructive']);
  expect(drop.code, drop.stderr).toBe(0);
}, CLI_TIMEOUT_MS);

afterAll(() => {
  if (testDir && existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
  if (testDir) rmSync(`${testDir}-home`, { recursive: true, force: true });
});

test(
  'lane list --json emits every lane with id, status, issueId, sessionId, agentId, branches, worktreePath, createdAt, updatedAt',
  () => {
    const r = runCli(['lane', 'list', '--json']);
    expect(r.code, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as { activeLaneId: string | null; lanes: LaneJson[] };
    expect(out.activeLaneId).toBeNull();
    expect(out.lanes.map((l) => l.id).sort()).toEqual([bound, unbound, dropped].sort());

    for (const l of out.lanes) {
      for (const k of ['id', 'status', 'issueId', 'sessionId', 'agentId', 'baseBranch', 'targetBranch', 'worktreePath', 'createdAt', 'updatedAt']) {
        expect(l, `${l.id} lacks ${k}`).toHaveProperty(k);
      }
      expect(typeof l.agentId).toBe('string');
      expect(typeof l.baseBranch).toBe('string');
      expect(typeof l.targetBranch).toBe('string');
      expect(Number.isNaN(Date.parse(l.createdAt as string))).toBe(false);
      expect(Number.isNaN(Date.parse(l.updatedAt as string))).toBe(false);
      expect(typeof l.opCount).toBe('number');
    }

    const byId = new Map(out.lanes.map((l) => [l.id, l]));
    expect(byId.get(bound)).toMatchObject({
      status: 'active',
      issueId: 'issue:TRL-7',
      sessionId: 'claude:7649b1bb-c956-455a-9093-600148fdb7c0',
      targetBranch: 'main',
    });
    // Absent optional fields are null, not missing.
    expect(byId.get(unbound)).toMatchObject({ status: 'active', issueId: null, sessionId: 'ses_dd62aa8c0001' });
    expect(byId.get(dropped)).toMatchObject({ status: 'dropped', issueId: null, sessionId: null });
  },
  CLI_TIMEOUT_MS,
);

test(
  'lane list --json keeps --active filtering and is plain JSON (no banner, no color)',
  () => {
    const r = runCli(['lane', 'list', '--active', '--json']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.trimStart().startsWith('{')).toBe(true);
    const out = JSON.parse(r.stdout) as { lanes: LaneJson[] };
    expect(out.lanes.map((l) => l.id).sort()).toEqual([bound, unbound].sort());
  },
  CLI_TIMEOUT_MS,
);

test(
  'bare `lane --json` (parent command) emits the same JSON',
  () => {
    const r = runCli(['lane', '--json']);
    expect(r.code, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as { lanes: LaneJson[] };
    expect(out.lanes).toHaveLength(3);
  },
  CLI_TIMEOUT_MS,
);
