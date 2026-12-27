/**
 * Contract tests for the d840d47 EAVStore changes.
 *
 * These pin the *observable* behaviour that the optimisation changed, so a future
 * refactor of the index buckets or the free-slot recycling cannot silently move
 * it. They are documentation with teeth: if one fails, update the JSDoc in
 * src/core/store/eav-store.ts and the CHANGELOG entry at the same time.
 *
 * Three contracts:
 *   1. totalFacts counts live facts, not backing-array slots (tombstones excluded).
 *   2. index reads (getFactsByEntity / ByAttribute / ByValue) stay chronological.
 *   3. getAllFacts() and snapshot() expose backing-array order, which is NOT
 *      chronological once a freed slot is reused.
 */
import { describe, it, expect } from 'vitest';
import { EAVStore } from '../../src/core/store/eav-store.js';

const fact = (v: number) => ({ e: 'x', a: 'p', v });

describe('EAVStore contracts (d840d47)', () => {
  it('totalFacts excludes tombstones', () => {
    const store = new EAVStore();
    store.addFacts([fact(1), fact(2), fact(3)]);
    expect(store.getStats().totalFacts).toBe(3);

    store.deleteFacts([fact(2)]);
    // Before d840d47 this reported 3 (array length), not 2.
    expect(store.getStats().totalFacts).toBe(2);
    expect(store.getAllFacts()).toHaveLength(2);
  });

  it('index reads stay chronological after a delete and re-add', () => {
    const store = new EAVStore();
    store.addFacts([fact(1), fact(2), fact(3)]);
    store.deleteFacts([fact(2)]);
    store.addFacts([fact(4)]);

    const values = (fs: { v: unknown }[]) => fs.map((f) => f.v);
    expect(values(store.getFactsByEntity('x'))).toEqual([1, 3, 4]);
    expect(values(store.getFactsByAttribute('p'))).toEqual([1, 3, 4]);
    expect(values(store.getFactsByValue('p', 4))).toEqual([4]);
  });

  it('getAllFacts exposes array order, not chronological order', () => {
    const store = new EAVStore();
    store.addFacts([fact(1), fact(2), fact(3)]);
    store.deleteFacts([fact(2)]);
    store.addFacts([fact(4)]); // reuses slot 1

    // 4 reuses the slot vacated by 2, so it lands before 3 in the backing array.
    // This is the documented drift; index reads above are unaffected.
    expect(store.getAllFacts().map((f) => f.v)).toEqual([1, 4, 3]);
    expect(store.snapshot().facts.map((f) => f.v)).toEqual([1, 4, 3]);
  });

  it('recycles freed slots instead of growing the array', () => {
    const store = new EAVStore();
    for (let i = 0; i < 50; i++) {
      store.addFacts([{ e: 'e', a: 'n', v: i }]);
      store.deleteFacts([{ e: 'e', a: 'n', v: i }]);
    }
    // One slot is created, freed, and reused 50 times.
    expect(store.getAllFacts()).toHaveLength(0);
    expect(store.getStats().totalFacts).toBe(0);
    expect(store.snapshot().facts).toHaveLength(0);
  });

  it('promotes a singleton bucket to a Set and demotes it back', () => {
    const store = new EAVStore();
    store.addFacts([fact(1)]);
    expect(store.getFactsByEntity('x')).toHaveLength(1);

    store.addFacts([fact(2)]);
    expect(store.getFactsByEntity('x')).toHaveLength(2);

    store.deleteFacts([fact(2)]);
    expect(store.getFactsByEntity('x').map((f) => f.v)).toEqual([1]);

    // Bucket demoted back to a singleton must still dedupe and index correctly.
    store.addFacts([fact(3)]);
    expect(store.getFactsByEntity('x').map((f) => f.v)).toEqual([1, 3]);
    store.addFacts([fact(3)]); // duplicate is skipped
    expect(store.getFactsByEntity('x')).toHaveLength(2);
  });

  it('skips duplicates of a value many entities share, including after deletes', () => {
    const store = new EAVStore();
    const type = (i: number) => ({ e: `file:${i}`, a: 'type', v: 'FileNode' });
    const files = Array.from({ length: 50 }, (_, i) => type(i));
    store.addFacts(files);
    store.addFacts(files);
    expect(store.getStats().totalFacts).toBe(50);

    store.deleteFacts([type(7)]);
    store.addFacts([type(7), type(7), type(8)]);
    expect(store.getStats().totalFacts).toBe(50);
  });

  it('dedupes by type, and when one entity has more values than share the value', () => {
    const store = new EAVStore();
    store.addFacts([fact(1), fact(2), fact(3), { e: 'y', a: 'p', v: 1 }]);
    store.addFacts([fact(1), { e: 'x', a: 'p', v: '1' }]);
    expect(store.getStats().totalFacts).toBe(5);
  });

  it('restore does not scan every entity that shares a value', () => {
    const store = new EAVStore();
    const facts = Array.from({ length: 40_000 }, (_, i) => ({ e: `file:${i}`, a: 'type', v: 'FileNode' }));
    const start = performance.now();
    store.restore({ facts, links: [], catalog: [] });
    // Linear takes well under a second; the quadratic scan took far longer.
    expect(performance.now() - start).toBeLessThan(3_000);
    expect(store.getStats().totalFacts).toBe(40_000);
  });
});
