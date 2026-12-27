/**
 * Declared attribute cardinality (ADR 0071 decision 1).
 *
 * `one`: a new value replaces every value the entity held for the attribute.
 * `many`: values collect until retracted.
 *
 * Every attribute a kernel op asserts belongs here; `KernelAttribute` makes an
 * undeclared name a compile error in `decompose`. Generic store writes
 * (`vcs:storeAssert` and friends) carry attributes Trellis does not own and are
 * neither constrained nor cleared by this table (decision 1, point 5).
 *
 * @module trellis/vcs
 */

export type Cardinality = 'one' | 'many';

/**
 * Attributes written by kernel ops in `decompose`. Every one holds a single
 * value today. Decided by attribute name only, never by reading the store.
 */
const KERNEL_ATTRIBUTES = {
  alias: 'one',
  alternatives: 'one',
  assignee: 'one',
  atOpHash: 'one',
  attestedBy: 'one',
  baseBranch: 'one',
  baseOpHash: 'one',
  claimedAt: 'one',
  claimedLaneId: 'one',
  claimedSessionId: 'one',
  closedAt: 'one',
  command: 'one',
  contentHash: 'one',
  context: 'one',
  createdAt: 'one',
  createdBy: 'one',
  defaultVisibility: 'one',
  description: 'one',
  durationMs: 'one',
  errorKind: 'one',
  exitCode: 'one',
  forkKind: 'one',
  fromOpHash: 'one',
  headOpHash: 'one',
  issueId: 'one',
  issueType: 'one',
  kind: 'one',
  labels: 'one',
  laneId: 'one',
  language: 'one',
  lastGitCommit: 'one',
  lastModified: 'one',
  lastOutput: 'one',
  lastRunAt: 'one',
  message: 'one',
  name: 'one',
  ok: 'one',
  outputSummary: 'one',
  owner: 'one',
  parentLaneId: 'one',
  parentZone: 'one',
  path: 'one',
  pauseNote: 'one',
  pausedAt: 'one',
  priority: 'one',
  promotedToBranch: 'one',
  queryShape: 'one',
  rationale: 'one',
  repoId: 'one',
  resultBytes: 'one',
  resultRows: 'one',
  resumedAt: 'one',
  retracted: 'one',
  role: 'one',
  sessionId: 'one',
  size: 'one',
  startedAt: 'one',
  status: 'one',
  suite: 'one',
  targetBranch: 'one',
  text: 'one',
  title: 'one',
  toOpHash: 'one',
  tokens: 'one',
  toolInput: 'one',
  toolName: 'one',
  trigger: 'one',
  type: 'one',
  virtualBaseOpHash: 'one',
  zoneId: 'one',
} as const satisfies Record<string, Cardinality>;

/**
 * Generic-store attributes whose cardinality the causal fold also reads. They
 * are not kernel attributes: `tags` is written by generic entity ops and the
 * core ontology stores it as a multi-select.
 */
const GENERIC_ATTRIBUTES = {
  tags: 'many',
} as const satisfies Record<string, Cardinality>;

/** The table: kernel attributes plus the generic attributes the fold knows. */
export const ATTRIBUTE_CARDINALITY = {
  ...KERNEL_ATTRIBUTES,
  ...GENERIC_ATTRIBUTES,
} as const satisfies Record<string, Cardinality>;

/** Per-principal grant attribute prefix (`grant:<principal>`), all `one`. */
export const GRANT_ATTRIBUTE_PREFIX = 'grant:';

/**
 * An attribute a kernel op may assert. An undeclared kernel attribute does not
 * compile (ADR 0071 decision 1, point 4).
 */
export type KernelAttribute =
  | keyof typeof KERNEL_ATTRIBUTES
  | `grant:${string}`;

/** The attribute name of a zone grant for one principal. */
export function grantAttribute(principal: string): `grant:${string}` {
  return `${GRANT_ATTRIBUTE_PREFIX}${principal}`;
}

/**
 * Declared cardinality of an attribute. A grant attribute is `one` by prefix;
 * an attribute not in the table (a generic store write) defaults to `one`,
 * the same rule the causal fold and the Rust replay use.
 */
export function cardinalityOf(a: string): Cardinality {
  if (a.startsWith(GRANT_ATTRIBUTE_PREFIX)) return 'one';
  if (Object.prototype.hasOwnProperty.call(ATTRIBUTE_CARDINALITY, a)) {
    return ATTRIBUTE_CARDINALITY[a as keyof typeof ATTRIBUTE_CARDINALITY];
  }
  return 'one';
}

/** Whether a new value replaces whatever the entity held for this attribute. */
export function isOneAttribute(a: string): boolean {
  return cardinalityOf(a) === 'one';
}
