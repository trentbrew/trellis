/**
 * Which MCP calls only read. A successful read is not written to the op log:
 * each decision record replays the whole log again and grows it (TRL-225).
 * Unlisted tools count as writes, so a new tool is recorded until added here.
 */

const READ_ONLY_TOOLS = new Set([
  'trellis_status',
  'trellis_log',
  'trellis_files',
  'trellis_diff',
  'trellis_parse',
  'trellis_semantic_diff',
  'trellis_issue_list',
  'trellis_issue_readiness',
  'trellis_refs',
  'trellis_refs_broken',
  'trellis_search',
  'trellis_decision_list',
  'trellis_decision_show',
  'trellis_decision_chain',
  'trellis_profile_get',
  'trellis_context_pack',
]);

/** Tools that read or write depending on their `action`. */
const READ_ONLY_ACTIONS: Record<string, ReadonlySet<string>> = {
  trellis_branch: new Set(['list']),
  trellis_milestone: new Set(['list']),
  trellis_garden: new Set(['list', 'search', 'stats']),
};

export function isReadOnlyCall(
  toolName: string,
  params: Record<string, unknown> = {},
): boolean {
  if (READ_ONLY_TOOLS.has(toolName)) return true;
  return READ_ONLY_ACTIONS[toolName]?.has(String(params.action)) ?? false;
}
