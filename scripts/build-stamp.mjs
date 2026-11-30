#!/usr/bin/env node
/**
 * Write dist/build-info.json for the CLI's `--version` output.
 *
 * Runs as the last step of `npm run build`. The stamp records the commit the
 * bundle was built from, because package.json alone cannot distinguish a
 * fresh build from a stale global install.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function git(args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const commit = git(['rev-parse', 'HEAD']) || 'unknown';
const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']) || 'unknown';
const dirty = git(['status', '--porcelain']) !== '';

const info = {
  name: pkg.name,
  version: pkg.version,
  commit,
  branch,
  dirty,
  builtAt: new Date().toISOString(),
};

mkdirSync(resolve(root, 'dist'), { recursive: true });
writeFileSync(resolve(root, 'dist', 'build-info.json'), `${JSON.stringify(info, null, 2)}\n`);

console.log(`build stamp: ${pkg.version} ${commit.slice(0, 7)}${dirty ? ' (dirty)' : ''} on ${branch}`);
