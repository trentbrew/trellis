import { describe, test, expect } from 'vitest';
import { formatVersion } from '../../src/cli/build-info.js';

describe('formatVersion', () => {
  test('appends the build commit and date', () => {
    expect(
      formatVersion('4.2.2', {
        commit: '36d0f96abcdef0123456789',
        branch: 'main',
        dirty: false,
        builtAt: '2026-11-30T10:00:00.000Z',
      }),
    ).toBe('4.2.2 (build 36d0f96 2026-11-30)');
  });

  test('marks a dirty build', () => {
    expect(
      formatVersion('4.2.2', { commit: '36d0f96abcdef', dirty: true, builtAt: '2026-11-30T10:00:00.000Z' }),
    ).toBe('4.2.2 (build 36d0f96-dirty 2026-11-30)');
  });

  test('falls back to the bare version without a stamp', () => {
    expect(formatVersion('4.2.2', null)).toBe('4.2.2');
    expect(formatVersion('4.2.2', { commit: 'unknown' })).toBe('4.2.2');
  });

  test('omits an unparseable build date', () => {
    expect(formatVersion('4.2.2', { commit: '36d0f96abcdef', builtAt: 'not-a-date' })).toBe(
      '4.2.2 (build 36d0f96)',
    );
  });
});
