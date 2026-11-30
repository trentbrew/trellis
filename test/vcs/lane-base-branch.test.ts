/**
 * TRL-81 — lanes fork from the integration branch, not a stale currentBranch.
 *
 * `issue start` switches currentBranch to the issue branch. `issue close` left
 * it there, so every later lane forked from (and targeted) a closed issue's
 * branch.
 *
 * Branch names are only half of it: the journal is linear and a branch head only
 * moves while that branch is current, so after issue work the integration
 * branch's recorded head is old. Lanes and promotes must not use that old head.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { execSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TrellisVcsEngine } from '../../src/engine.js';
import { buildCausalGraphSnapshot } from '../../src/ui/causal-graph-snapshot.js';
import { buildLanesSnapshot } from '../../src/ui/lanes-snapshot.js';

const TEST_ROOT = join(tmpdir(), `trellis-lane-base-branch-${process.pid}-${Date.now().toString(36)}`);

describe('lane base — integration branch, not stale currentBranch', () => {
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

  /** The repo state TRL-81 found: parked on an issue branch. */
  async function parkOnIssueBranch(): Promise<string> {
    const id = await newIssue('Stale branch');
    await engine.startIssue(id, { lane: false });
    expect(engine.getCurrentBranch()).toMatch(/^issue\//);
    return id;
  }

  const position = (hash: string) =>
    engine.getOps().findIndex((op) => op.hash === hash);

  test('a lane created after its issue closes forks from the integration branch', async () => {
    const id = await newIssue('Close me');
    await engine.startIssue(id);
    await engine.runCriteria(id);
    await engine.closeIssue(id, { confirm: true });

    const lane = await engine.createLane();

    expect(lane.baseBranch).toBe('main');
    expect(lane.targetBranch).toBe('main');
  });

  test('default base ignores currentBranch even while that issue is open', async () => {
    await parkOnIssueBranch();

    const lane = await engine.createLane();

    expect(lane.baseBranch).toBe('main');
    expect(lane.targetBranch).toBe('main');
  });

  test('default base head includes work journaled while on another branch', async () => {
    await parkOnIssueBranch();
    await engine.createStoreEntity('thing:later', 'Thing', { name: 'later' });
    const work = engine
      .getOps()
      .findLast((op) => op.kind === 'vcs:storeAssert')!;

    const lane = await engine.createLane();

    expect(position(lane.baseOpHash)).toBeGreaterThanOrEqual(position(work.hash));
  });

  test('child fork of a default lane sees work journaled on another branch', async () => {
    await parkOnIssueBranch();
    await engine.createStoreEntity('thing:later', 'Thing', { name: 'later' });
    const parent = await engine.createLane();
    const child = await engine.forkLane(parent.id, { forkKind: 'child' });

    await engine.enterLane(child.id);

    expect(engine.getStore().getFactsByEntity('thing:later').length).toBeGreaterThan(0);
  });

  test('promote conflict detection sees integration work on another branch', async () => {
    await engine.createStoreEntity('thing:shared', 'Thing', { name: 'base' });
    await parkOnIssueBranch();
    await engine.createStoreEntity('thing:later', 'Thing', { name: 'later' });
    const lane = await engine.createLane();

    const plan = await engine.promoteLane(lane.id, { dryRun: true });

    expect(position(plan.snapshotHead)).toBeGreaterThanOrEqual(
      position(lane.baseOpHash),
    );
  });

  test('promote advances the lane target branch, not currentBranch', async () => {
    await parkOnIssueBranch();
    const lane = await engine.createLane();
    await engine.enterLane(lane.id);
    await engine.createStoreEntity('thing:lane', 'Thing', { name: 'lane-work' });
    const before = engine.getOps().length;

    const result = await engine.promoteLane(lane.id, { milestone: false });

    expect(result.promoted).toBe(true);
    const ops = engine.getOps().slice(before);
    const complete = ops.findIndex((op) => op.kind === 'vcs:lanePromoteComplete');
    const advance = ops
      .slice(0, complete)
      .findLast((op) => op.kind === 'vcs:branchAdvance');
    expect(advance?.vcs?.branchName).toBe('main');
  });

  test('reported integration head matches the one lanes fork from', async () => {
    await parkOnIssueBranch();
    await engine.createStoreEntity('thing:later', 'Thing', { name: 'later' });
    const lane = await engine.createLane();
    const forkedAt = position(lane.baseOpHash);

    expect(position(engine.getBranchHeadOpHash('main')!)).toBeGreaterThanOrEqual(forkedAt);
    expect(position(engine.summarizeLane(lane.id).integrationHead!)).toBeGreaterThanOrEqual(forkedAt);
  });

  test('dashboards report the integration branch, not currentBranch', async () => {
    await parkOnIssueBranch();

    expect(buildLanesSnapshot(engine, TEST_ROOT).integrationBranch).toBe('main');
    expect(buildCausalGraphSnapshot(engine).integrationBranch).toBe('main');
  });

  test('an explicit fromBranch is still honored', async () => {
    await parkOnIssueBranch();
    const branch = engine.getCurrentBranch();
    engine.switchBranch('main');

    const lane = await engine.createLane({ fromBranch: branch });

    expect(lane.baseBranch).toBe(branch);
    expect(lane.targetBranch).toBe(branch);
  });

  test('close resets currentBranch from the closed issue branch, and persists it', async () => {
    const id = await newIssue('Close me');
    await engine.startIssue(id, { lane: false });
    await engine.runCriteria(id);

    await engine.closeIssue(id, { confirm: true });

    expect(engine.getCurrentBranch()).toBe('main');
    const state = JSON.parse(
      readFileSync(join(TEST_ROOT, '.trellis', 'state.json'), 'utf-8'),
    );
    expect(state.currentBranch).toBe('main');
  });

  test('closing another issue leaves currentBranch alone', async () => {
    const other = await newIssue('Other');
    await parkOnIssueBranch();
    const branch = engine.getCurrentBranch();
    await engine.runCriteria(other);

    await engine.closeIssue(other, { confirm: true });

    expect(engine.getCurrentBranch()).toBe(branch);
  });

  test('close without confirm leaves currentBranch alone', async () => {
    const id = await parkOnIssueBranch();
    const branch = engine.getCurrentBranch();

    await engine.runCriteria(id);
    await engine.closeIssue(id);

    expect(engine.getCurrentBranch()).toBe(branch);
  });
});

describe('lane base — git ref for the integration branch', () => {
  const ROOT = `${TEST_ROOT}-git`;
  const git = (cwd: string, command: string) =>
    execSync(`git -C "${cwd}" ${command}`, { encoding: 'utf-8', stdio: 'pipe' }).trim();

  beforeEach(() => {
    rmSync(ROOT, { recursive: true, force: true });
    mkdirSync(ROOT, { recursive: true });
  });

  afterEach(() => {
    rmSync(ROOT, { recursive: true, force: true });
  });

  test('a stale git main does not become the lane worktree base', async () => {
    git(ROOT, 'init -q -b main');
    git(ROOT, 'config user.email test@example.invalid');
    git(ROOT, 'config user.name test');
    writeFileSync(join(ROOT, '.gitignore'), '.trellis\n');
    writeFileSync(join(ROOT, 'a.txt'), 'old\n');
    git(ROOT, 'add -A');
    git(ROOT, 'commit -qm old');
    git(ROOT, 'checkout -qb feature');
    writeFileSync(join(ROOT, 'a.txt'), 'new\n');
    writeFileSync(join(ROOT, 'b.txt'), 'new file\n');
    git(ROOT, 'add -A');
    git(ROOT, 'commit -qm new');
    // Uncommitted edit to a file that differs from main: `checkout main` refuses.
    writeFileSync(join(ROOT, 'a.txt'), 'dirty\n');

    const engine = new TrellisVcsEngine({
      rootPath: ROOT,
      lanes: { worktreeBind: true },
    });
    await engine.initRepo({ indexWorkspace: false });

    const lane = await engine.createLane();

    expect(git(lane.worktreePath!, 'rev-parse HEAD')).toBe(git(ROOT, 'rev-parse HEAD'));
    expect(existsSync(join(lane.worktreePath!, 'b.txt'))).toBe(true);
  });
});
