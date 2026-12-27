/**
 * A lane must not conflict with its own earlier ops (#38), and a real change on
 * integration must still block it, however many ops the lane has.
 */
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TrellisVcsEngine } from '../../src/engine.js';

describe('promote of several lane ops on one entity', () => {
  let root: string;
  let engine: TrellisVcsEngine;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'trellis-promote-self-'));
    engine = new TrellisVcsEngine({ rootPath: root });
    await engine.initRepo();
    engine.setCheckpointThreshold(0);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function inLane(work: () => Promise<unknown>): Promise<string> {
    const lane = await engine.createLane();
    await engine.enterLane(lane.id);
    await work();
    await engine.leaveLane();
    return lane.id;
  }

  const conflicts = async (laneId: string) =>
    (await engine.promoteLane(laneId, { dryRun: true })).blockingConflicts.map(
      (c) => `${c.class} ${c.entityId}.${c.attribute}`,
    );

  const values = (entity: string, attribute: string) =>
    engine.getStore().getFactsByEntity(entity).filter((f) => f.a === attribute).map((f) => f.v);

  test('creating an entity and then editing it promotes', async () => {
    const lane = await inLane(async () => {
      await engine.createStoreEntity('note:1', 'Note', { text: 'one' });
      await engine.addStoreFact('note:1', 'extra', 'two');
      await engine.addStoreFact('note:1', 'more', 'three');
    });
    expect(await conflicts(lane)).toEqual([]);
    expect((await engine.promoteLane(lane)).promoted).toBe(true);
    expect(values('note:1', 'text')).toEqual(['one']);
    expect(values('note:1', 'extra')).toEqual(['two']);
    expect(values('note:1', 'more')).toEqual(['three']);
  });

  test('a title changed twice promotes to the last value', async () => {
    const id = (await engine.createIssue('first')).vcs!.issueId!;
    const lane = await inLane(async () => {
      await engine.updateIssue(id, { title: 'second' });
      await engine.updateIssue(id, { title: 'third' });
    });
    expect((await engine.promoteLane(lane)).promoted).toBe(true);
    expect(engine.getIssue(id)?.title).toBe('third');
  });

  // Only that promote carries both ops: reading the value back is a separate
  // store bug, with or without lanes (re-adding a held value keeps its place).
  test('a title changed and changed back promotes both ops', async () => {
    const id = (await engine.createIssue('first')).vcs!.issueId!;
    const lane = await inLane(async () => {
      await engine.updateIssue(id, { title: 'second' });
      await engine.updateIssue(id, { title: 'first' });
    });
    const result = await engine.promoteLane(lane);
    expect(result.promoted).toBe(true);
    expect(result.opsToReplay).toHaveLength(2);
  });

  test('integration changing the same attribute still blocks', async () => {
    const id = (await engine.createIssue('first')).vcs!.issueId!;
    const lane = await inLane(async () => {
      await engine.updateIssue(id, { title: 'second' });
      await engine.updateIssue(id, { title: 'third' });
    });
    await engine.updateIssue(id, { title: 'integration' });
    expect(await conflicts(lane)).toContain(`hard issue:${id.replace(/^issue:/, '')}.title`);
  });

  test('integration changing another attribute still blocks a later lane op', async () => {
    await engine.createStoreEntity('note:1', 'Note', { text: 'base' });
    const lane = await inLane(async () => {
      // A safe op first, so the fork state has already moved when note:1 is checked.
      await engine.createStoreEntity('note:2', 'Note', { text: 'mine' });
      await engine.addStoreFact('note:2', 'extra', 'x');
      await engine.addStoreFact('note:1', 'extra', 'x');
    });
    await engine.addStoreFact('note:1', 'reviewed', 'yes');
    expect(await conflicts(lane)).toEqual(['soft note:1.reviewed']);
  });

  test('both sides creating the same entity still blocks', async () => {
    const lane = await inLane(async () => {
      await engine.createStoreEntity('note:1', 'Note', { text: 'lane' });
      await engine.addStoreFact('note:1', 'extra', 'x');
    });
    await engine.createStoreEntity('note:1', 'Note', { text: 'integration' });
    expect(await conflicts(lane)).toContain('hard note:1.text');
  });
});
