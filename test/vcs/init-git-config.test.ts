/** The engine constructor's `git` option takes effect, like `lanes` (TRL-81 follow-up). */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TrellisVcsEngine } from '../../src/engine.js';

describe('engine constructor git option', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), `trellis-init-git-config-${process.pid}-`));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const configPath = () => join(root, '.trellis', 'config.json');
  const persisted = () => JSON.parse(readFileSync(configPath(), 'utf-8'));
  const configured = (engine: TrellisVcsEngine) => (engine as any).config.git;

  test('init persists it over the defaults', async () => {
    const engine = new TrellisVcsEngine({
      rootPath: root,
      git: { branch: 'trunk', syncOnPromote: false },
    });

    await engine.initRepo({ indexWorkspace: false });

    expect(persisted().git).toEqual({ branch: 'trunk', syncOnPromote: false, remote: 'origin' });
  });

  test('applies when the persisted config has no git section', async () => {
    await new TrellisVcsEngine({ rootPath: root }).initRepo({ indexWorkspace: false });
    const { git: _, ...withoutGit } = persisted();
    writeFileSync(configPath(), JSON.stringify(withoutGit));

    const engine = new TrellisVcsEngine({ rootPath: root, git: { branch: 'trunk' } });
    engine.open();

    expect(configured(engine)).toEqual({ branch: 'trunk' });
  });

  test('the persisted git section wins on open', async () => {
    await new TrellisVcsEngine({ rootPath: root, git: { branch: 'saved' } })
      .initRepo({ indexWorkspace: false });

    const engine = new TrellisVcsEngine({ rootPath: root, git: { branch: 'trunk' } });
    engine.open();

    expect(configured(engine).branch).toBe('saved');
  });
});
