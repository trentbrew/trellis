/**
 * Declared vocabularies (ADR 0069): the allowed values of an enum-shaped field
 * come from lexicons, not from a list in engine code.
 *
 * A lexicon bundle declares values for `Type.field` targets in its manifest:
 *
 * ```json
 * { "id": "vm", "version": "0.1.0", "extends": { "Device.kind": ["vm"] } }
 * ```
 *
 * Trellis's own values are declared the same way, by the built-in `trellis`
 * lexicon below, so built-ins and extensions go through one resolver. A value
 * no lexicon declares is refused (fail closed).
 *
 * Sources, in order: the built-in lexicon, then every `<dir>/<bundle>/lexicon.json`
 * under `~/.trellis/lexicons` and each directory in `TRELLIS_LEXICON_PATH`
 * (path-delimiter separated). A bundle that doesn't parse is reported and
 * contributes nothing; it never widens a vocabulary.
 *
 * @module trellis/lexicon
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { homedir } from 'os';
import { delimiter, join } from 'path';

/** The part of a lexicon bundle manifest this module reads. */
export interface LexiconManifest {
  id: string;
  version?: string;
  /** `Type.field` → values this lexicon adds to that field's vocabulary. */
  extends?: Record<string, string[]>;
}

export interface LoadedLexicon {
  manifest: LexiconManifest;
  /** Where the manifest came from: `builtin` or an absolute file path. */
  source: string;
}

export interface LexiconLoadError {
  source: string;
  message: string;
}

export interface Vocabulary {
  target: string;
  /** Declared values, in first-declared order. */
  values: string[];
  /** Value → `id@version` of each lexicon that declares it. */
  declaredBy: Record<string, string[]>;
}

/** Trellis's own vocabularies, declared as a lexicon like any other. */
export const TRELLIS_LEXICON: LexiconManifest = {
  id: 'trellis',
  version: '1.0.0',
  extends: {
    'Device.kind': ['desktop', 'cli', 'cloud-sprite', 'sandbox'],
    'Device.transport': ['ws', 'http', 'iroh'],
    'Device.syncState': ['idle', 'syncing', 'behind', 'diverged', 'offline'],
  },
};

const TARGET_RE = /^[A-Z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;
const VALUE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Validate a parsed manifest's shape. Returns an error message, or undefined. */
export function checkManifest(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'manifest is not an object';
  const m = raw as Record<string, unknown>;
  if (typeof m.id !== 'string' || !m.id.trim()) return 'manifest needs a string "id"';
  if (m.extends === undefined) return undefined;
  if (!m.extends || typeof m.extends !== 'object' || Array.isArray(m.extends)) {
    return '"extends" must be an object of "Type.field": [values]';
  }
  for (const [target, values] of Object.entries(m.extends as Record<string, unknown>)) {
    if (!TARGET_RE.test(target)) return `"extends" key "${target}" is not Type.field`;
    if (!Array.isArray(values)) return `"extends.${target}" must be an array`;
    for (const v of values) {
      if (typeof v !== 'string' || !VALUE_RE.test(v)) {
        return `"extends.${target}" value ${JSON.stringify(v)} must match ${VALUE_RE}`;
      }
    }
  }
  return undefined;
}

/** Directories searched for lexicon bundles. */
export function lexiconSearchDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = [join(env.HOME ?? homedir(), '.trellis', 'lexicons')];
  for (const d of (env.TRELLIS_LEXICON_PATH ?? '').split(delimiter)) {
    if (d.trim()) dirs.push(d.trim());
  }
  return [...new Set(dirs)];
}

/**
 * Load the built-in lexicon plus every bundle under `dirs`. A directory entry is
 * a bundle when it holds `lexicon.json`. Unparseable bundles go to `errors`.
 */
export function loadLexicons(
  dirs: string[] = lexiconSearchDirs(),
): { lexicons: LoadedLexicon[]; errors: LexiconLoadError[] } {
  const lexicons: LoadedLexicon[] = [{ manifest: TRELLIS_LEXICON, source: 'builtin' }];
  const errors: LexiconLoadError[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch (err) {
      errors.push({ source: dir, message: err instanceof Error ? err.message : String(err) });
      continue;
    }
    for (const name of entries) {
      const file = join(dir, name, 'lexicon.json');
      try {
        if (!statSync(join(dir, name)).isDirectory() || !existsSync(file)) continue;
      } catch {
        continue;
      }
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        const problem = checkManifest(raw);
        if (problem) errors.push({ source: file, message: problem });
        else lexicons.push({ manifest: raw as LexiconManifest, source: file });
      } catch (err) {
        errors.push({ source: file, message: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  return { lexicons, errors };
}

const label = (m: LexiconManifest) => (m.version ? `${m.id}@${m.version}` : m.id);

/** The vocabulary for one `Type.field` target across the given lexicons. */
export function vocabulary(target: string, lexicons: LoadedLexicon[]): Vocabulary {
  const values: string[] = [];
  const declaredBy: Record<string, string[]> = {};
  for (const { manifest } of lexicons) {
    for (const v of manifest.extends?.[target] ?? []) {
      if (!declaredBy[v]) {
        declaredBy[v] = [];
        values.push(v);
      }
      if (!declaredBy[v].includes(label(manifest))) declaredBy[v].push(label(manifest));
    }
  }
  return { target, values, declaredBy };
}

/** Every target any loaded lexicon declares values for. */
export function vocabularyTargets(lexicons: LoadedLexicon[]): string[] {
  const targets = new Set<string>();
  for (const { manifest } of lexicons) for (const t of Object.keys(manifest.extends ?? {})) targets.add(t);
  return [...targets].sort();
}

/**
 * Throw unless a lexicon declares `value` for `target`. The message lists the
 * declared values and any bundles that failed to load, since a broken bundle is
 * the likeliest reason an expected value is missing.
 */
export function assertDeclared(
  target: string,
  value: string,
  loaded: { lexicons: LoadedLexicon[]; errors: LexiconLoadError[] } = loadLexicons(),
): void {
  const vocab = vocabulary(target, loaded.lexicons);
  if (vocab.declaredBy[value]) return;
  const field = target.split('.')[1] ?? target;
  let message = `Unknown ${target === 'Device.kind' ? 'device kind' : field}: ${value} (${vocab.values.join(', ')}). `
    + `Declare it in a lexicon bundle's "extends": { "${target}": ["${value}"] } under ${lexiconSearchDirs().join(' or ')}`;
  if (loaded.errors.length) {
    message += `. Lexicons that failed to load: ${loaded.errors.map((e) => `${e.source} (${e.message})`).join('; ')}`;
  }
  throw new Error(message);
}
