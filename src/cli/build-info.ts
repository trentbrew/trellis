import { existsSync, readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const here = dirname(fileURLToPath(import.meta.url));

export interface BuildInfo {
  name?: string;
  version?: string;
  commit?: string;
  branch?: string;
  dirty?: boolean;
  builtAt?: string;
}

/**
 * Stamp written by scripts/build-stamp.mjs at build time.
 *
 * `--version` alone cannot tell a stale global install from a fresh one: the
 * same package version can be built from very different source. Reading the
 * stamp makes "which commit is this binary?" answerable, which is how the
 * `--ac` fix sat unshipped on 2026-11-30 behind a ten-day-old dist.
 */
export function readBuildInfo(): BuildInfo | null {
  let dir = here;
  for (let i = 0; i < 6; i++) {
    const candidate = resolve(dir, 'dist', 'build-info.json');
    if (existsSync(candidate)) {
      try {
        return JSON.parse(readFileSync(candidate, 'utf8')) as BuildInfo;
      } catch {
        return null;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Pure formatter so the presentation is testable without a built tree. */
export function formatVersion(version: string, info: BuildInfo | null): string {
  if (!info?.commit || info.commit === 'unknown') return version;
  const commit = info.commit.slice(0, 7);
  const dirty = info.dirty ? '-dirty' : '';
  const when = info.builtAt && !Number.isNaN(Date.parse(info.builtAt)) ? ` ${info.builtAt.slice(0, 10)}` : '';
  return `${version} (build ${commit}${dirty}${when})`;
}
