import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { TrellisVcsEngine } from '../../src/engine.js';
import {
  laneIssueKey,
  plainIssueId,
  sameIssue,
  loadLaneMeta,
  saveLaneMeta,
} from '../../src/vcs/lane.js';

const TEST_ROOT = `/tmp/trellis-lane-issue-key-${process.pid}-${Date.now().toString(36)}`;

/**
 * A lane's `issueId` used to be stored exactly as the caller passed it, so
 * `lane create --issue TRL-135` wrote a bare `TRL-135` while every other path
 * wrote `issue:TRL-135`. findLaneForIssue only matched the prefixed form, so
 * the duplicate check missed and a second lane could claim the same issue.
 * That produced the unbound duplicate lanes reported by turtle-agent-health.
 */
describe('lane issue key normalisation', () => {
  test('laneIssueKey prefixes bare ids and leaves prefixed ones alone', () => {
    expect(laneIssueKey('TRL-135')).toBe('issue:TRL-135');
    expect(laneIssueKey('issue:TRL-135')).toBe('issue:TRL-135');
    expect(laneIssueKey(undefined)).toBeUndefined();
    expect(laneIssueKey('')).toBeUndefined();
    expect(laneIssueKey('   ')).toBeUndefined();
  });

  test('plainIssueId strips the prefix', () => {
    expect(plainIssueId('issue:TRL-135')).toBe('TRL-135');
    expect(plainIssueId('TRL-135')).toBe('TRL-135');
    expect(plainIssueId(undefined)).toBeUndefined();
  });

  test('sameIssue matches across both storage shapes', () => {
    expect(sameIssue('TRL-135', 'issue:TRL-135')).toBe(true);
    expect(sameIssue('issue:TRL-136', 'TRL-136')).toBe(true);
    expect(sameIssue('TRL-135', 'TRL-136')).toBe(false);
    expect(sameIssue(undefined, 'TRL-135')).toBe(false);
  });
});

describe('createLane issue binding', () => {
  let engine: TrellisVcsEngine;

  beforeEach(async () => {
    rmSync(TEST_ROOT, { recursive: true, force: true });
    mkdirSync(TEST_ROOT, { recursive: true });
    engine = new TrellisVcsEngine({ rootPath: TEST_ROOT });
    await engine.initRepo();
    engine.setCheckpointThreshold(0);
  });

  afterEach(() => {
    rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  test('stores a bare issue id in canonical prefixed form', async () => {
    const lane = await engine.createLane({ issueId: 'TRL-135' });
    const meta = loadLaneMeta(join(TEST_ROOT, '.trellis'), lane.id)!;
    expect(meta.issueId).toBe('issue:TRL-135');
  });

  test('refuses a second lane for the same issue', async () => {
    const first = await engine.createLane({ issueId: 'TRL-135' });
    await expect(engine.createLane({ issueId: 'TRL-135' })).rejects.toThrow(
      /already linked to TRL-135/,
    );
    await expect(
      engine.createLane({ issueId: 'issue:TRL-135' }),
    ).rejects.toThrow(/already linked to TRL-135/);
    expect(engine.findLaneForIssue('TRL-135')?.id).toBe(first.id);
  });

  test('dedupes against a legacy bare-issue lane already on disk', async () => {
    const trellisDir = join(TEST_ROOT, '.trellis');
    // A lane written before the fix: bare issueId in meta.json.
    const legacy = await engine.createLane({});
    const meta = loadLaneMeta(trellisDir, legacy.id)!;
    saveLaneMeta(trellisDir, { ...meta, issueId: 'TRL-136' });

    expect(engine.findLaneForIssue('TRL-136')?.id).toBe(legacy.id);
    expect(engine.findLaneForIssue('issue:TRL-136')?.id).toBe(legacy.id);
    await expect(engine.createLane({ issueId: 'TRL-136' })).rejects.toThrow(
      /already linked to TRL-136/,
    );
  });
});
