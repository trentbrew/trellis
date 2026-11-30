import { readFileSync, realpathSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import chalk from 'chalk';
import { TrellisVcsEngine } from '../engine.js';
import { formatVersion, readBuildInfo } from './build-info.js';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Published package version: the nearest package.json named `trellis` above this
 * module. A fixed `../../package.json` is right from src/cli/ but not from a bundled
 * dist/ chunk, where it lands above the package (and printed 0.0.0).
 */
export function cliVersion(): string {
  let dir = here;
  for (let i = 0; i < 6; i++) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === 'trellis' && typeof pkg.version === 'string') {
        return formatVersion(pkg.version, readBuildInfo());
      }
    } catch {
      /* no package.json here */
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return '0.0.0';
}

function canonicalRoot(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/** Walk up from path (or cwd) and return the nearest Trellis repo root, if any. */
export function findRepoRoot(pathOpt?: string): string | undefined {
  const start = resolve(pathOpt ?? process.cwd());
  const home = process.env.HOME || process.env.USERPROFILE || '';
  let dir = start;
  while (true) {
    if (TrellisVcsEngine.isRepo(dir)) {
      // Skip home-directory repos unless the starting path IS home itself.
      // Home dirs tend to have massive ops journals (tracking everything)
      // and cause 30-90s full replays on every command.
      if (dir === home && start !== home) {
        /* skip — walk up */
      } else {
        return canonicalRoot(dir);
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Resolve a Trellis repo root from an explicit path or cwd.
 * Walks up parent directories when the starting path is inside a repo
 * (e.g. packages/opencode under a monorepo root with .trellis).
 */
export function resolveRepoRoot(pathOpt?: string): string {
  const start = resolve(pathOpt ?? process.cwd());
  const found = findRepoRoot(pathOpt);
  if (found) return found;
  failNotRepo(start, pathOpt);
}

export function failNotRepo(start: string, pathOpt?: string): never {
  console.error(chalk.red('Not a TrellisVCS repository.'));
  console.error(chalk.dim(`  looked from: ${start}`));
  if (pathOpt && resolve(pathOpt) !== process.cwd()) {
    console.error(chalk.dim(`  -p:          ${resolve(pathOpt)}`));
  }
  console.error(chalk.dim(`  cwd:         ${process.cwd()}`));
  console.error(
    chalk.dim(
      '  Hint: run from the repo root, pass -p <path>, or run `trellis init`.',
    ),
  );
  process.exit(1);
}
