import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const cliPath = join(repoRoot, 'src/cli/index.ts');

function run(args: string[], home: string) {
  const env = { ...process.env, HOME: home, TRELLIS_NO_SNAPSHOT: '1' };
  delete env.TRELLIS_LANE_ID;
  try {
    const stdout = execFileSync(process.execPath, ['--import', 'tsx', cliPath, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      env,
      stdio: 'pipe',
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error: any) {
    return {
      status: error?.status ?? 1,
      stdout: error?.stdout?.toString?.() ?? '',
      stderr: error?.stderr?.toString?.() ?? '',
    };
  }
}

describe('home path guards', () => {
  let home: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'trellis-home-guard-')));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('init refuses $HOME', () => {
    const out = run(
      ['init', '-p', home, '--no-interactive', '--identity', 'skip'],
      home,
    );
    expect(out.status).toBe(1);
    expect(out.stderr).toContain('Refusing to initialize');
    expect(existsSync(join(home, '.trellis', 'config.json'))).toBe(false);
  });

  it('init --force-home permits $HOME', () => {
    const out = run(
      [
        'init',
        '-p',
        home,
        '--no-interactive',
        '--identity',
        'skip',
        '--minimal',
        '--force-home',
      ],
      home,
    );
    expect(out.status).toBe(0);
    expect(existsSync(join(home, '.trellis', 'config.json'))).toBe(true);
  });

  it('journal catch-up refuses $HOME', () => {
    mkdirSync(join(home, '.trellis'), { recursive: true });
    writeFileSync(join(home, '.trellis', 'config.json'), '{}');

    const out = run(['git', 'journal', 'catch-up', '-p', home, '--json'], home);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain('Refusing to journal');
  });
});
