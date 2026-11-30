/**
 * TRL-81 follow-up — a git sync never moves the checkout.
 *
 * It used to `git checkout <git.branch|defaultBranch>` (else `checkout -B`)
 * before staging, even with nothing to commit. In a shared tree that swaps the
 * files under every other agent, and lands the commit on a branch other than
 * the one holding the work.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { execSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TrellisVcsEngine } from '../../src/engine.js';
import { syncIntegrationToGit } from '../../src/git/git-sync.js';

let ROOT = '';
let REMOTE = '';

const git = (command: string, cwd = ROOT) =>
  execSync(`git -C "${cwd}" ${command}`, { encoding: 'utf-8', stdio: 'pipe' }).trim();
const current = () => git('branch --show-current');
const tip = (ref: string) => git(`rev-parse ${ref}`);

beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), `trellis-sync-checkout-${process.pid}-`));
  REMOTE = `${ROOT}-remote.git`;
  execSync(`git init -q --bare "${REMOTE}"`);
  git('init -q -b main');
  git('config user.email test@example.invalid');
  git('config user.name test');
  writeFileSync(join(ROOT, '.gitignore'), '.trellis/\n');
  git('add -A');
  git('commit -qm old');
  git('checkout -qb feature');
  writeFileSync(join(ROOT, 'feature-only.txt'), 'feature\n');
  git('add -A');
  git('commit -qm feature');
  git(`remote add origin "${REMOTE}"`);
});

afterEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(REMOTE, { recursive: true, force: true });
});

describe('syncIntegrationToGit — checkout', () => {
  test('nothing to commit: the checkout does not move', () => {
    syncIntegrationToGit({ rootPath: ROOT, message: 'noop', paths: [] });

    expect(current()).toBe('feature');
    expect(existsSync(join(ROOT, 'feature-only.txt'))).toBe(true);
  });

  test('commits onto the checked-out branch and reports it', () => {
    writeFileSync(join(ROOT, 'mine.txt'), 'mine\n');
    const main = tip('main');

    const result = syncIntegrationToGit({ rootPath: ROOT, message: 'x', paths: ['mine.txt'] });

    expect(result).toMatchObject({ committed: true, branch: 'feature' });
    expect(current()).toBe('feature');
    expect(tip('main')).toBe(main);
    expect(tip('feature')).toBe(result.commitHash);
  });

  test('required branch not checked out: stages and commits nothing', () => {
    writeFileSync(join(ROOT, 'mine.txt'), 'mine\n');
    const [main, feature] = [tip('main'), tip('feature')];

    const result = syncIntegrationToGit({ rootPath: ROOT, branch: 'main', message: 'x' });

    expect(result.committed).toBe(false);
    expect(result.skipped).toMatch(/'feature' is checked out.*'main'/);
    expect(current()).toBe('feature');
    expect([tip('main'), tip('feature')]).toEqual([main, feature]);
    expect(git('status --porcelain')).toBe('?? mine.txt');
  });

  test('required branch that does not exist is not created', () => {
    const result = syncIntegrationToGit({ rootPath: ROOT, branch: 'ghost', message: 'x' });

    expect(result.skipped).toBeDefined();
    expect(current()).toBe('feature');
    expect(git('branch --list ghost')).toBe('');
  });

  test('detached HEAD: commits nothing', () => {
    git('checkout -q --detach');
    writeFileSync(join(ROOT, 'mine.txt'), 'mine\n');
    const head = tip('HEAD');

    const result = syncIntegrationToGit({ rootPath: ROOT, message: 'x' });

    expect(result.skipped).toMatch(/detached/);
    expect(tip('HEAD')).toBe(head);
    expect(current()).toBe('');
  });

  test('push never publishes a branch other than the integration branch', () => {
    writeFileSync(join(ROOT, 'mine.txt'), 'mine\n');

    const result = syncIntegrationToGit({
      rootPath: ROOT, message: 'x', push: true, remote: 'origin', pushBranch: 'main',
    });

    expect(result).toMatchObject({ committed: true, pushed: false });
    expect(result.pushSkipped).toMatch(/'feature'/);
    expect(git('for-each-ref', REMOTE)).toBe('');
  });

  test('push publishes the integration branch when it is checked out', () => {
    git('checkout -q main');
    writeFileSync(join(ROOT, 'mine.txt'), 'mine\n');

    const result = syncIntegrationToGit({
      rootPath: ROOT, message: 'x', push: true, remote: 'origin', pushBranch: 'main',
    });

    expect(result.pushed).toBe(true);
    expect(git('rev-parse main', REMOTE)).toBe(result.commitHash);
  });
});

describe('engine git sync — checkout', () => {
  async function engineWith(gitConfig?: { branch: string }) {
    const engine = new TrellisVcsEngine({ rootPath: ROOT });
    await engine.initRepo({ indexWorkspace: false });
    if (gitConfig) {
      const path = join(ROOT, '.trellis', 'config.json');
      const config = JSON.parse(readFileSync(path, 'utf-8'));
      writeFileSync(path, JSON.stringify({ ...config, git: gitConfig }));
    }
    const opened = new TrellisVcsEngine({ rootPath: ROOT });
    opened.open();
    return opened;
  }
  const lastGitSync = (engine: TrellisVcsEngine) =>
    engine.getOps().findLast((op) => op.kind === 'vcs:gitSync');

  test('no git.branch: commits on HEAD and records that branch', async () => {
    const engine = await engineWith();
    writeFileSync(join(ROOT, 'mine.txt'), 'mine\n');

    const result = await engine.syncGitIntegration({ force: true, paths: ['mine.txt'] });

    expect(result.committed).toBe(true);
    expect(current()).toBe('feature');
    expect(lastGitSync(engine)?.vcs?.gitBranch).toBe('feature');
  });

  test('configured git.branch not checked out: skips and records nothing', async () => {
    const engine = await engineWith({ branch: 'main' });
    writeFileSync(join(ROOT, 'mine.txt'), 'mine\n');

    const result = await engine.syncGitIntegration({ force: true });

    expect(result.skipped).toBeDefined();
    expect(current()).toBe('feature');
    expect(lastGitSync(engine)).toBeUndefined();
  });

  test('configured git.branch is the git base of integration lanes', async () => {
    const engine = new TrellisVcsEngine({ rootPath: ROOT, lanes: { worktreeBind: true } });
    await engine.initRepo({ indexWorkspace: false });
    const path = join(ROOT, '.trellis', 'config.json');
    const config = JSON.parse(readFileSync(path, 'utf-8'));
    writeFileSync(path, JSON.stringify({ ...config, git: { branch: 'main' } }));
    const opened = new TrellisVcsEngine({ rootPath: ROOT });
    opened.open();

    const lane = await opened.createLane();

    expect(git('rev-parse HEAD', lane.worktreePath!)).toBe(tip('main'));
  });
});
