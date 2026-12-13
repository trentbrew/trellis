import { describe, expect, test } from 'bun:test';
import { wrapToolHandler } from '../../src/decisions/auto-capture.js';
import { HookRegistry } from '../../src/decisions/index.js';
import type { DecisionInput } from '../../src/decisions/types.js';
import { isReadOnlyCall } from '../../src/mcp/read-only.js';

async function recorded(
  tool: string,
  params: Record<string, unknown>,
  handler: () => Promise<unknown> = async () => ({ content: [] }),
): Promise<DecisionInput[]> {
  const records: DecisionInput[] = [];
  const wrapped = wrapToolHandler(tool, handler, {
    hooks: new HookRegistry(),
    recorder: async (d) => void records.push(d),
    failuresOnly: isReadOnlyCall,
  });
  await wrapped(params).catch(() => {});
  return records;
}

describe('MCP decision capture scope (TRL-225)', () => {
  test('successful reads leave no record', async () => {
    expect(await recorded('trellis_issue_list', {})).toHaveLength(0);
    expect(await recorded('trellis_branch', { action: 'list' })).toHaveLength(0);
    expect(await recorded('trellis_garden', { action: 'stats' })).toHaveLength(0);
  });

  test('writes and unknown tools are recorded', async () => {
    expect(await recorded('trellis_issue_create', {})).toHaveLength(1);
    expect(await recorded('trellis_branch', { action: 'create' })).toHaveLength(1);
    expect(await recorded('trellis_garden', { action: 'revive' })).toHaveLength(1);
    expect(await recorded('trellis_issue_check', {})).toHaveLength(1);
    expect(await recorded('trellis_something_new', {})).toHaveLength(1);
  });

  test('failed reads are still recorded', async () => {
    const thrown = await recorded('trellis_status', {}, async () => {
      throw new Error('boom');
    });
    const flagged = await recorded('trellis_status', {}, async () => ({
      isError: true,
    }));
    expect(thrown).toHaveLength(1);
    expect(flagged).toHaveLength(1);
  });
});
