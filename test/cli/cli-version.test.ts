import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { cliVersion } from '../../src/cli/repo-path.js';
import { formatVersion, readBuildInfo } from '../../src/cli/build-info.js';

describe('cliVersion', () => {
  it('reports the trellis package version, not a fallback', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8'));
    // After a build, dist/build-info.json stamps the source commit (f298cd7),
    // so the version is exactly what formatVersion makes of the two.
    expect(cliVersion()).toBe(formatVersion(pkg.version, readBuildInfo()));
    expect(cliVersion().startsWith(pkg.version)).toBe(true);
    expect(cliVersion()).not.toBe('0.0.0');
  });

  it('stamps a build with its commit and date', () => {
    expect(formatVersion('1.2.3', null)).toBe('1.2.3');
    expect(formatVersion('1.2.3', { commit: 'unknown' } as never)).toBe('1.2.3');
    expect(
      formatVersion('1.2.3', { commit: 'cdbf2a1aaaa', dirty: false, builtAt: '2026-12-21T10:00:00Z' } as never),
    ).toBe('1.2.3 (build cdbf2a1 2026-12-21)');
  });
});
