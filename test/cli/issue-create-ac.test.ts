/**
 * `trellis issue create --ac` (TRL-73).
 *
 * `--ac "text" "test:cmd"` made two criteria: "text" with no command, and a
 * junk second one whose description was the command. A `test:` value right
 * after a description is now that description's command.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TrellisVcsEngine } from '../../src/engine.js';
import { parseAcceptanceCriteriaArgs } from '../../src/cli/issue-create-guard.js';

describe('parseAcceptanceCriteriaArgs', () => {
  test('a test: value after a description becomes its command', () => {
    expect(parseAcceptanceCriteriaArgs(['text', 'test:bun test x'])).toEqual([
      { description: 'text', command: 'bun test x' },
    ]);
  });

  test('a leading test: value stays a criterion of its own (documented form)', () => {
    expect(
      parseAcceptanceCriteriaArgs(['test:bun test x', 'Handles decorators']),
    ).toEqual([
      { description: 'bun test x', command: 'bun test x' },
      { description: 'Handles decorators' },
    ]);
  });

  test('plain values are one criterion each', () => {
    expect(parseAcceptanceCriteriaArgs(['a', 'b'])).toEqual([
      { description: 'a' },
      { description: 'b' },
    ]);
  });

  test('pairs alternate and a second test: in a row stands alone', () => {
    expect(
      parseAcceptanceCriteriaArgs(['a', 'test:ca', 'b', 'test:cb', 'test:solo']),
    ).toEqual([
      { description: 'a', command: 'ca' },
      { description: 'b', command: 'cb' },
      { description: 'solo', command: 'solo' },
    ]);
  });

  test('trims the command', () => {
    expect(parseAcceptanceCriteriaArgs(['a', 'test:  echo ok  '])).toEqual([
      { description: 'a', command: 'echo ok' },
    ]);
  });

  test('rejects an empty test: command', () => {
    expect(() => parseAcceptanceCriteriaArgs(['a', 'test:'])).toThrow(/no command/);
    expect(() => parseAcceptanceCriteriaArgs(['test:   '])).toThrow(/no command/);
  });
});

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const cliEntry = join(repoRoot, 'src/cli/index.ts');

describe('trellis issue create --ac (CLI)', () => {
  let root: string;

  beforeEach(async () => {
    root = realpathSync(
      mkdtempSync(join(tmpdir(), `trellis-trl73-cli-${process.pid}-`)),
    );
    const eng = new TrellisVcsEngine({ rootPath: root });
    await eng.initRepo();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** Run this checkout's CLI source, not the installed `trellis`. */
  function cli(args: string[]) {
    const env = { ...process.env };
    // The parent session's lane does not exist in this temp repo.
    delete env.TRELLIS_LANE_ID;
    const [cmd, pre] = process.versions.bun
      ? [process.execPath, [cliEntry]]
      : [join(repoRoot, 'node_modules/.bin/tsx'), [cliEntry]];
    return spawnSync(cmd, [...pre, ...args, '-p', root], {
      cwd: root,
      encoding: 'utf8',
      env,
    });
  }

  const criteriaOf = (id: string) => {
    const e = new TrellisVcsEngine({ rootPath: root });
    e.open();
    return e
      .getIssue(id)!
      .criteria.map((c) => ({ description: c.description, command: c.command }));
  };

  test(
    '--ac "text" "test:cmd" makes one criterion, not a junk second one',
    () => {
      const r = cli(['issue', 'create', '-t', 'ac pair', '--ac', 'text', 'test:echo ok']);
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('1 acceptance criteria');
      expect(criteriaOf('TRL-1')).toEqual([{ description: 'text', command: 'echo ok' }]);
    },
    60_000,
  );

  test(
    'inside an active lane, several --ac values stay distinct',
    async () => {
      const e = new TrellisVcsEngine({ rootPath: root });
      e.open();
      await e.enterLane((await e.createLane({})).id);

      const r = cli([
        'issue', 'create', '-t', 'ac lane',
        '--ac', 'one', 'test:echo 1',
        '--ac', 'two',
        '--ac', 'three', 'test:echo 3',
      ]);
      expect(r.status).toBe(0);
      expect(criteriaOf('TRL-1')).toEqual([
        { description: 'one', command: 'echo 1' },
        { description: 'two', command: undefined },
        { description: 'three', command: 'echo 3' },
      ]);
    },
    60_000,
  );

  test(
    'an empty test: command fails and creates nothing',
    () => {
      const r = cli(['issue', 'create', '-t', 'ac empty', '--ac', 'text', 'test:']);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/no command/);
      const e = new TrellisVcsEngine({ rootPath: root });
      e.open();
      expect(e.getIssue('TRL-1')).toBeFalsy();
    },
    60_000,
  );
});
