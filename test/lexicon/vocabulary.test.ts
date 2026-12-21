/**
 * Declared vocabularies (ADR 0069): enum-shaped fields take their allowed
 * values from lexicons, built-ins included, and refuse anything undeclared.
 */
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import {
  assertDeclared,
  checkManifest,
  lexiconSearchDirs,
  loadLexicons,
  TRELLIS_LEXICON,
  vocabulary,
  vocabularyTargets,
} from '../../src/lexicon/vocabulary.js';
import { createIdentity, saveIdentity } from '../../src/identity/index.js';
import { listDevices, provisionDevice } from '../../src/identity/pairing.js';

const VM_BUNDLE = {
  id: 'vm',
  version: '0.1.0',
  description: 'Try Omarchy VMs on this Mac as owned devices.',
  imports: ['global-graph@0.1'],
  types: ['Recipe', 'RecipeRun'],
  extends: { 'Device.kind': ['vm'] },
};

const originalHome = process.env.HOME;
const originalPath = process.env.TRELLIS_LEXICON_PATH;
let home: string;

function writeBundle(dir: string, name: string, manifest: unknown) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(
    join(dir, name, 'lexicon.json'),
    typeof manifest === 'string' ? manifest : JSON.stringify(manifest),
  );
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'lexicon-home-'));
  process.env.HOME = home;
  delete process.env.TRELLIS_LEXICON_PATH;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalPath === undefined) delete process.env.TRELLIS_LEXICON_PATH;
  else process.env.TRELLIS_LEXICON_PATH = originalPath;
});

describe('vocabulary resolver', () => {
  test('built-in device kinds come from the trellis lexicon', () => {
    const { lexicons, errors } = loadLexicons();
    expect(errors).toEqual([]);
    const v = vocabulary('Device.kind', lexicons);
    expect(v.values).toEqual(['desktop', 'cli', 'cloud-sprite', 'sandbox']);
    expect(v.declaredBy.sandbox).toEqual(['trellis@1.0.0']);
    expect(vocabularyTargets(lexicons)).toEqual(['Device.kind', 'Device.syncState', 'Device.transport']);
  });

  test('a bundle under ~/.trellis/lexicons extends a vocabulary', () => {
    writeBundle(join(home, '.trellis', 'lexicons'), 'vm@0.1', VM_BUNDLE);
    const { lexicons } = loadLexicons();
    const v = vocabulary('Device.kind', lexicons);
    expect(v.values).toContain('vm');
    expect(v.declaredBy.vm).toEqual(['vm@0.1.0']);
    expect(() => assertDeclared('Device.kind', 'vm')).not.toThrow();
  });

  test('TRELLIS_LEXICON_PATH adds search directories', () => {
    const extra = join(home, 'elsewhere');
    writeBundle(extra, 'vm@0.1', VM_BUNDLE);
    process.env.TRELLIS_LEXICON_PATH = extra;
    expect(lexiconSearchDirs()).toContain(extra);
    expect(vocabulary('Device.kind', loadLexicons().lexicons).values).toContain('vm');
  });

  test('two lexicons declaring the same value are both credited', () => {
    const dir = join(home, '.trellis', 'lexicons');
    writeBundle(dir, 'a', { id: 'a', extends: { 'Device.kind': ['sandbox'] } });
    const v = vocabulary('Device.kind', loadLexicons().lexicons);
    expect(v.values.filter((x) => x === 'sandbox')).toHaveLength(1);
    expect(v.declaredBy.sandbox).toEqual(['trellis@1.0.0', 'a']);
  });

  test('undeclared values fail closed, naming the declared ones', () => {
    expect(() => assertDeclared('Device.kind', 'vm')).toThrow(
      /Unknown device kind: vm \(desktop, cli, cloud-sprite, sandbox\)/,
    );
  });

  test('a malformed bundle is reported and never widens a vocabulary', () => {
    const dir = join(home, '.trellis', 'lexicons');
    writeBundle(dir, 'broken', '{ not json');
    writeBundle(dir, 'bad-shape', { id: 'x', extends: { 'Device.kind': ['Has Spaces'] } });
    writeBundle(dir, 'bad-target', { id: 'y', extends: { kind: ['vm'] } });
    const loaded = loadLexicons();
    expect(loaded.errors.map((e) => e.source).sort()).toEqual(
      ['bad-shape', 'bad-target', 'broken'].map((n) => join(dir, n, 'lexicon.json')),
    );
    expect(vocabulary('Device.kind', loaded.lexicons).values).toEqual(TRELLIS_LEXICON.extends!['Device.kind']);
    expect(() => assertDeclared('Device.kind', 'vm', loaded)).toThrow(/failed to load/);
  });

  test('checkManifest accepts a manifest without extends', () => {
    expect(checkManifest({ id: 'vcs', types: ['Issue'] })).toBeUndefined();
    expect(checkManifest({ types: [] })).toMatch(/"id"/);
  });
});

describe('device kinds through the pairing library', () => {
  let trellisDir: string;

  beforeEach(() => {
    trellisDir = join(home, 'repo', '.trellis');
    mkdirSync(trellisDir, { recursive: true });
    saveIdentity(trellisDir, createIdentity({ displayName: 'Owner' }));
  });

  const provision = (kind: string) =>
    provisionDevice(trellisDir, {
      devicePublicKey: createIdentity({ displayName: 'guest' }).publicKey,
      deviceId: `dev_${kind.replace(/[^a-z0-9]/g, '')}test`,
      kind,
    });

  test('vm is refused until a lexicon declares it, then accepted', () => {
    expect(() => provision('vm')).toThrow(/Unknown device kind: vm/);
    expect(listDevices(trellisDir).some((d) => d.kind === 'vm')).toBe(false);

    writeBundle(join(home, '.trellis', 'lexicons'), 'vm@0.1', VM_BUNDLE);
    const { record } = provision('vm');
    expect(record.kind).toBe('vm');
    expect(listDevices(trellisDir).some((d) => d.kind === 'vm')).toBe(true);
  });

  test('an undeclared kind still fails after vm is declared', () => {
    writeBundle(join(home, '.trellis', 'lexicons'), 'vm@0.1', VM_BUNDLE);
    expect(() => provision('toaster')).toThrow(/Unknown device kind: toaster/);
  });

  test('built-in kinds and no kind need no lexicon', () => {
    expect(provision('sandbox').record.kind).toBe('sandbox');
    const { record } = provisionDevice(trellisDir, {
      devicePublicKey: createIdentity({ displayName: 'nokind' }).publicKey,
      deviceId: 'dev_nokind',
    });
    expect(record.kind).toBeUndefined();
  });
});

describe('trellis pair provision --kind vm (CLI, scratch HOME)', () => {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const cliPath = join(repoRoot, 'src/cli/index.ts');

  function cli(args: string[]) {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, TRELLIS_NO_SNAPSHOT: '1' };
    delete env.TRELLIS_LANE_ID;
    delete env.TRELLIS_LEXICON_PATH;
    try {
      const stdout = execFileSync(process.execPath, ['--import', 'tsx', cliPath, ...args], {
        cwd: repoRoot, encoding: 'utf8', env, stdio: 'pipe',
      });
      return { status: 0, stdout, stderr: '' };
    } catch (error: any) {
      return { status: error?.status ?? 1, stdout: String(error?.stdout ?? ''), stderr: String(error?.stderr ?? '') };
    }
  }

  test('fails closed, then succeeds once a lexicon declares vm, with no engine change', () => {
    const repo = join(home, 'scratch');
    mkdirSync(join(repo, '.trellis'), { recursive: true });
    saveIdentity(join(repo, '.trellis'), createIdentity({ displayName: 'Owner' }));
    const key = createIdentity({ displayName: 'guest' }).publicKey;
    const args = ['pair', 'provision', '-p', repo, '--public-key', key, '--kind', 'vm', '--device-id', 'dev_scratchtest', '--json'];

    const refused = cli(args);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/Unknown device kind: vm/);

    writeBundle(join(home, '.trellis', 'lexicons'), 'vm@0.1', VM_BUNDLE);
    const values = cli(['lexicon', 'values', 'Device.kind', '--json']);
    expect(JSON.parse(values.stdout).declaredBy.vm).toEqual(['vm@0.1.0']);

    const ok = cli(args);
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout).record).toMatchObject({ deviceId: 'dev_scratchtest', kind: 'vm' });

    const other = cli(['pair', 'provision', '-p', repo, '--public-key', key, '--kind', 'toaster', '--json']);
    expect(other.status).toBe(1);
  }, 60_000);
});
