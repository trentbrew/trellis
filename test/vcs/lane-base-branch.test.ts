/**
 * TRL-81 — a closed issue's branch must not stay current or seed new lanes.
 *
 * `issue start` switches currentBranch to the issue branch. `issue close` left
 * it there, so every later lane forked from (and targeted) a closed issue's
 * branch.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TrellisVcsEngine } from '../../src/engine.js';

const TEST_ROOT = join(tmpdir(), `trellis-lane-base-branch-${process.pid}-${Date.now().toString(36)}`);

describe('lane base — closed issue branch', () => {
  let engine: TrellisVcsEngine;

  beforeEach(async () => {
    rmSync(TEST_ROOT, { recursive: true, force: true });
    mkdirSync(TEST_ROOT, { recursive: true });
    engine = new TrellisVcsEngine({ rootPath: TEST_ROOT });
    await engine.initRepo();
    engine.setCheckpointThreshold(0);
  });

  afterEach(() => {
    rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  async function newIssue(title: string): Promise<string> {
    // A criterion of its own stops `issue start` attaching the default suite.
    const op = await engine.createIssue(title, {
      criteria: [{ description: 'OK', command: 'true' }],
    });
    return op.vcs!.issueId!;
  }

  /** Start an issue without a lane, leaving its branch current. */
  async function parkOnIssueBranch(title = 'Parked'): Promise<string> {
    const id = await newIssue(title);
    await engine.startIssue(id, { lane: false });
    expect(engine.getCurrentBranch()).toMatch(/^issue\//);
    return id;
  }

  async function close(id: string): Promise<void> {
    await engine.runCriteria(id);
    await engine.closeIssue(id, { confirm: true });
  }

  /** The repo state TRL-81 found: a closed issue's branch is still current. */
  async function strandOnClosedBranch(): Promise<string> {
    const id = await parkOnIssueBranch();
    const branch = engine.getCurrentBranch();
    await close(id);
    engine.switchBranch(branch);
    return branch;
  }

  const position = (hash: string) =>
    engine.getOps().findIndex((op) => op.hash === hash);

  const persistedBranch = () =>
    JSON.parse(readFileSync(join(TEST_ROOT, '.trellis', 'state.json'), 'utf-8'))
      .currentBranch;

  // --- the criterion -------------------------------------------------------

  test('a lane created after its issue closes forks from the integration branch', async () => {
    const id = await newIssue('Close me');
    await engine.startIssue(id);
    const branch = engine.getCurrentBranch();
    // The lane `issue start` makes still targets the issue branch.
    const started = engine.listLanes().find((l) => l.issueId === `issue:${id}`)!;
    expect(started.targetBranch).toBe(branch);
    await engine.leaveLane();
    await engine.createStoreEntity('thing:during', 'Thing', { name: 'during' });
    const work = engine.getOps().findLast((op) => op.kind === 'vcs:storeAssert')!;
    await close(id);

    const lane = await engine.createLane();

    expect(lane.baseBranch).toBe('main');
    expect(lane.targetBranch).toBe('main');
    // Not the head main had before the issue started.
    expect(position(lane.baseOpHash)).toBeGreaterThan(position(work.hash));
  });

  // --- close resets currentBranch -----------------------------------------

  test('only a confirmed, accepted close resets currentBranch, and persists it', async () => {
    const id = await parkOnIssueBranch();
    const branch = engine.getCurrentBranch();

    await expect(engine.closeIssue(id, { confirm: true })).rejects.toThrow(
      /criteria not passing/,
    );
    expect(persistedBranch()).toBe(branch);

    await engine.runCriteria(id);
    await engine.closeIssue(id);
    expect(engine.getCurrentBranch()).toBe(branch);

    await engine.closeIssue(id, { confirm: true });
    expect(engine.getCurrentBranch()).toBe('main');
    expect(persistedBranch()).toBe('main');
  });

  test('close returns to the branch that was current before issue start', async () => {
    await engine.createBranch('feature');
    engine.switchBranch('feature');
    const other = await newIssue('Other');
    const id = await parkOnIssueBranch();
    const branch = engine.getCurrentBranch();

    // Closing an issue whose branch is not current changes nothing.
    await close(other);
    expect(engine.getCurrentBranch()).toBe(branch);

    await close(id);
    expect(engine.getCurrentBranch()).toBe('feature');
  });

  test('close returns to a still-open issue branch', async () => {
    await parkOnIssueBranch('First');
    const first = engine.getCurrentBranch();
    const second = await parkOnIssueBranch('Second');

    await close(second);

    expect(engine.getCurrentBranch()).toBe(first);
  });

  test('close skips a previous branch whose issue is closed', async () => {
    const first = await parkOnIssueBranch('First');
    const second = await parkOnIssueBranch('Second');
    await close(first);

    await close(second);

    expect(engine.getCurrentBranch()).toBe('main');
  });

  test('close falls back when the previous branch was deleted', async () => {
    await engine.createBranch('feature');
    engine.switchBranch('feature');
    const id = await parkOnIssueBranch();
    await engine.deleteBranch('feature');

    await close(id);

    expect(engine.getCurrentBranch()).toBe('main');
  });

  // --- lane creation ignores a closed issue's branch -----------------------

  test('a default lane skips a current branch only while its issue is closed', async () => {
    const id = await parkOnIssueBranch();
    const branch = engine.getCurrentBranch();
    await close(id);
    engine.switchBranch(branch);

    const fallback = await engine.createLane();
    expect(fallback.baseBranch).toBe('main');
    expect(fallback.targetBranch).toBe('main');

    // An explicit fromBranch is honored, even a closed one.
    const explicit = await engine.createLane({ fromBranch: branch });
    expect(explicit.baseBranch).toBe(branch);
    expect(explicit.targetBranch).toBe(branch);

    // Reopened: the current branch is the default base again.
    await engine.reopenIssue(id);
    const reopened = await engine.createLane();
    expect(reopened.baseBranch).toBe(branch);
  });

  test('a split lane does not use a current branch of a closed issue', async () => {
    await strandOnClosedBranch();

    const { meta } = await engine.splitLane();

    expect(meta.baseBranch).toBe('main');
    expect(meta.targetBranch).toBe('main');
  });
});

describe('lane git base — integration branch', () => {
  const root = `${TEST_ROOT}-git`;
  const file = join(root, 'app.txt');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf-8',
      stdio: 'pipe',
    }).trim();

  beforeEach(() => {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function commit(content: string): string {
    writeFileSync(file, content);
    git(root, 'add', 'app.txt');
    git(root, 'commit', '-m', content.trim());
    return git(root, 'rev-parse', 'HEAD');
  }

  // The turtleos shape: worktreeBind, a closed issue's branch current, git
  // `main` behind the checked-out HEAD, and a dirty file.
  test('a fallback lane starts at HEAD, not a stale git main, and keeps dirt', async () => {
    git(root, 'init', '-b', 'main');
    git(root, 'config', 'user.email', 'test@trellis.dev');
    git(root, 'config', 'user.name', 'Test');
    const stale = commit('old\n');
    git(root, 'checkout', '-b', 'work');
    const head = commit('new\n');

    const engine = new TrellisVcsEngine({ rootPath: root });
    await engine.initRepo();
    engine.setCheckpointThreshold(0);
    const op = await engine.createIssue('Parked', {
      criteria: [{ description: 'OK', command: 'true' }],
    });
    const id = op.vcs!.issueId!;
    await engine.startIssue(id, { lane: false });
    const branch = engine.getCurrentBranch();
    await engine.runCriteria(id);
    await engine.closeIssue(id, { confirm: true });
    engine.switchBranch(branch);
    writeFileSync(file, 'dirty\n');

    const lane = await engine.createLane();

    expect(lane.baseBranch).toBe('main');
    expect(git(lane.worktreePath!, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(join(lane.worktreePath!, 'app.txt'), 'utf-8')).toBe(
      'dirty\n',
    );
    expect(git(root, 'rev-parse', 'main')).toBe(stale);
  });

  test('a configured git.branch is the integration git base', async () => {
    git(root, 'init', '-b', 'main');
    git(root, 'config', 'user.email', 'test@trellis.dev');
    git(root, 'config', 'user.name', 'Test');
    commit('old\n');
    git(root, 'checkout', '-b', 'trunk');
    const trunk = commit('trunk\n');
    git(root, 'checkout', '-b', 'work');
    commit('new\n');

    const engine = new TrellisVcsEngine({
      rootPath: root,
      git: { branch: 'trunk' },
    });
    await engine.initRepo();

    const lane = await engine.createLane();

    expect(git(lane.worktreePath!, 'rev-parse', 'HEAD')).toBe(trunk);
  });
});
