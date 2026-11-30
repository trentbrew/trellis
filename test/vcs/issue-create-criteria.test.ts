/**
 * Issue criteria authoring (TRL-73).
 *
 * Inside a lane, `createIssue({ criteria })` stored N copies of the LAST
 * criterion, all on one id, so `ac-rm` removed every copy at once.
 *
 * Cause: `engine._ctx()` captured `this.store` by value. Inside a lane, an
 * integration write (issueCreate, criterionAdd) replaces `this.store` with a
 * freshly materialized store. createIssue holds one ctx across its whole
 * addCriterion loop, so every add counted criteria in the stale store, saw
 * zero, and minted `ac-1`. Each add's description fact then landed on that one
 * entity (last write wins), and each add's `criterionOf` link was kept as a
 * separate copy.
 *
 * Integration-only repos never swap the store, which is why the bug only
 * showed up where an `activeLaneId` was set. The turtleos MCP server is one
 * such place: `getEngine` calls `open()`, which restores the active lane.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { rmSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { TrellisVcsEngine } from '../../src/engine.js';
import { createVcsOp } from '../../src/vcs/ops.js';
import type { CriterionInfo } from '../../src/vcs/issue.js';

const THREE = [
  { description: 'first', command: 'echo one' },
  { description: 'second' },
  { description: 'third', command: 'echo three' },
];

const shape = (cs: CriterionInfo[]) =>
  cs.map((c) => ({ description: c.description, command: c.command }));

function expectExactlyThree(cs: CriterionInfo[]) {
  expect(shape(cs)).toEqual([
    { description: 'first', command: 'echo one' },
    { description: 'second', command: undefined },
    { description: 'third', command: 'echo three' },
  ]);
  expect(new Set(cs.map((c) => c.id)).size).toBe(3);
}

let root: string;
let engine: TrellisVcsEngine;

async function enterFreshLane(e: TrellisVcsEngine): Promise<string> {
  const lane = await e.createLane({});
  await e.enterLane(lane.id);
  return lane.id;
}

function reopen(): TrellisVcsEngine {
  const e = new TrellisVcsEngine({ rootPath: root });
  e.open();
  return e;
}

beforeEach(async () => {
  root = mkdtempSync(
    join(tmpdir(), `trellis-trl73-${process.pid}-${Date.now().toString(36)}-`),
  );
  engine = new TrellisVcsEngine({ rootPath: root });
  await engine.initRepo();
  engine.setCheckpointThreshold(0);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('createIssue with criteria (TRL-73)', () => {
  test('on integration, each criterion is persisted once', async () => {
    const op = await engine.createIssue('t', { criteria: THREE });
    expectExactlyThree(engine.getIssue(op.vcs!.issueId!)!.criteria);
  });

  test('inside a lane, each criterion is persisted once', async () => {
    await enterFreshLane(engine);
    const op = await engine.createIssue('t', { criteria: THREE });
    const id = op.vcs!.issueId!;

    expectExactlyThree(engine.getIssue(id)!.criteria);
    // And from the op log, the way the next CLI/MCP call will see it.
    expectExactlyThree(reopen().getIssue(id)!.criteria);
  });

  test('inside a lane, ac-rm removes exactly one criterion', async () => {
    await enterFreshLane(engine);
    const op = await engine.createIssue('t', { criteria: THREE });
    const id = op.vcs!.issueId!;

    await engine.removeCriterion(id, 2);

    expect(
      reopen()
        .getIssue(id)!
        .criteria.map((c) => c.description),
    ).toEqual(['first', 'third']);
  });
});

describe('issues already corrupted by TRL-73', () => {
  /** Write criterionAdd ops onto one fixed id: the pre-fix lane-mode shape. */
  async function addOnId(issueId: string, criterionId: string, description: string) {
    const ctx = (engine as any)._ctx();
    const op = await createVcsOp('vcs:criterionAdd', {
      agentId: ctx.agentId,
      previousHash: ctx.getLastOp()?.hash,
      vcs: { issueId, criterionId, criterionDescription: description },
    });
    await ctx.applyOp(op);
  }

  test('a criterion linked N times reads as one criterion', async () => {
    const op = await engine.createIssue('t');
    const id = op.vcs!.issueId!;
    for (const d of ['a', 'b', 'c']) {
      await addOnId(id, `criterion:${id}:ac-1`, d);
    }

    const cs = reopen().getIssue(id)!.criteria;
    expect(cs.map((c) => c.id)).toEqual([`criterion:${id}:ac-1`]);
  });

  test('cleanup: ac-rm then re-add mints fresh ids that never collide', async () => {
    const op = await engine.createIssue('t');
    const id = op.vcs!.issueId!;
    for (const d of ['a', 'b', 'c']) {
      await addOnId(id, `criterion:${id}:ac-1`, d);
    }
    // Pre-fix minting counted links (3), so a later add landed on ac-4 and
    // left ac-2 and ac-3 unused. count + 1 over distinct entities would now
    // mint ac-3 and then ac-4, colliding with this one.
    await addOnId(id, `criterion:${id}:ac-4`, 'added after corruption');

    await engine.removeCriterion(id, 1); // retract the merged ac-1
    for (const d of ['a', 'b', 'c']) await engine.addCriterion(id, d);

    const cs = reopen().getIssue(id)!.criteria;
    expect(cs.map((c) => c.description)).toEqual([
      'added after corruption',
      'a',
      'b',
      'c',
    ]);
    expect(new Set(cs.map((c) => c.id)).size).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// The real MCP server, as an agent reaches it over stdio
// ---------------------------------------------------------------------------

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const mcpEntry = join(repoRoot, 'src/mcp/index.ts');

/**
 * Spawn `src/mcp/index.ts --path <root>` with cwd = root. The MCP decision
 * recorder writes into the cwd repo, so the cwd must never be this checkout.
 */
async function connectMcp(): Promise<Client> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  // The parent session's lane does not exist in this temp repo.
  delete env.TRELLIS_LANE_ID;
  // vitest's setup file sets this; under `bun test` nothing does.
  env.TRELLIS_OPLOG_MIRROR_DIR ??= mkdtempSync(join(tmpdir(), 'trellis-trl73-mirror-'));

  const [command, args] = process.versions.bun
    ? [process.execPath, ['run', mcpEntry]]
    : [join(repoRoot, 'node_modules/.bin/tsx'), [mcpEntry]];

  const transport = new StdioClientTransport({
    command,
    args: [...args, '--quiet', '--path', root],
    cwd: root,
    env,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'trl73-test', version: '0.0.0' });
  await client.connect(transport);
  return client;
}

describe('MCP trellis_issue_create (TRL-73)', () => {
  for (const inLane of [false, true]) {
    test(
      `persists each distinct criterion exactly once (${inLane ? 'active lane' : 'integration'})`,
      async () => {
        if (inLane) await enterFreshLane(engine);

        const client = await connectMcp();
        try {
          const res: any = await client.callTool({
            name: 'trellis_issue_create',
            arguments: { path: root, title: 'mcp criteria', criteria: THREE },
          });
          expect(res.isError).toBeFalsy();
          const id = /Issue created: (\S+)/.exec(res.content[0].text)![1]!;

          expectExactlyThree(reopen().getIssue(id)!.criteria);
        } finally {
          await client.close();
        }
      },
      60_000,
    );
  }
});
