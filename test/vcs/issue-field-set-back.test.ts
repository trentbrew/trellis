/** Setting an issue field back to an earlier value must take effect (#39). */
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TrellisVcsEngine } from '../../src/engine.js';

describe('issue fields hold the value set last', () => {
  let root: string;
  let engine: TrellisVcsEngine;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'trellis-issue-set-back-'));
    engine = new TrellisVcsEngine({ rootPath: root });
    await engine.initRepo();
    engine.setCheckpointThreshold(0);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const facts = (e: TrellisVcsEngine, id: string, attribute: string) =>
    e.getStore()
      .getFactsByEntity(`issue:${id.replace(/^issue:/, '')}`)
      .filter((f) => f.a === attribute)
      .map((f) => f.v);

  test.each([
    ['title', 'first', 'second'],
    ['description', 'a', 'b'],
    ['priority', 'high', 'low'],
    ['labels', ['x', 'y'], ['z']],
    ['assignee', 'agent:p', 'agent:q'],
  ] as const)('%s', async (field, first, second) => {
    const other = (await engine.createIssue('untouched', { priority: 'low' })).vcs!.issueId!;
    const id = (await engine.createIssue('issue')).vcs!.issueId!;
    for (const value of [first, second, first]) await engine.updateIssue(id, { [field]: value });

    expect(engine.getIssue(id)?.[field]).toEqual(first);
    expect(facts(engine, id, field)).toHaveLength(1);
    expect(engine.getIssue(other)?.title).toBe('untouched');

    // A fresh process replays the journal to the same answer.
    const reopened = new TrellisVcsEngine({ rootPath: root });
    reopened.open();
    expect(reopened.getIssue(id)?.[field]).toEqual(first);
  });

  test('an update leaves the fields it does not name alone', async () => {
    const id = (await engine.createIssue('t', { priority: 'high', description: 'd' })).vcs!.issueId!;
    await engine.updateIssue(id, { title: 't2' });
    expect(engine.getIssue(id)).toMatchObject({ title: 't2', priority: 'high', description: 'd' });
  });

  test('a description can be cleared', async () => {
    const id = (await engine.createIssue('t', { description: 'd' })).vcs!.issueId!;
    await engine.updateIssue(id, { description: '' });
    expect(facts(engine, id, 'description')).toEqual(['']);
  });
});
