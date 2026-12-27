/**
 * The secret key behind this store's Iroh endpoint id (ADR 0060 decision 3).
 *
 * Random, kept per store under `~/.trellis/wire-keys/`. It used to be a hash of
 * the repo path or DID, which anyone could compute, and two machines with the
 * same path got the same endpoint id. It stays outside the repo so that copying
 * or committing `.trellis/` cannot copy the key.
 */

import { createHash, randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const KEY = /^[0-9a-f]{64}$/;

export function wireSecretKey(rootPath: string, home = homedir()): number[] {
  const dir = join(home, '.trellis', 'wire-keys');
  const file = join(dir, createHash('sha256').update(realpathSync(rootPath)).digest('hex').slice(0, 32));
  const read = (): number[] | undefined => {
    let text: string;
    try {
      text = readFileSync(file, 'utf-8').trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    // Never replaced silently: a new key would strand every shared ticket.
    if (!KEY.test(text)) throw new Error(`Wire key is damaged: ${file}. Move it away to make a new one.`);
    return [...Buffer.from(text, 'hex')];
  };

  const existing = read();
  if (existing) return existing;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Written whole, then linked: of two first runs, one wins and both read it.
  const draft = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(draft, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  try {
    linkSync(draft, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  } finally {
    unlinkSync(draft);
  }
  return read()!;
}
