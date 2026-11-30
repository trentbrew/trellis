/**
 * TrellisVCS Core — EAV Store, Kernel, Persistence, Middleware
 *
 * Inlined from trellis-core for single-package publish.
 * Consumers: `import { EAVStore, Fact, TrellisKernel } from 'trellis/core'`
 *
 * @module trellis/core
 */

// EAV Store
export { EAVStore, flatten, jsonEntityFacts } from './store/eav-store.js';

export type {
  Atom,
  EntityRef,
  Fact,
  FactMeta,
  Source,
  Link,
  CatalogEntry,
  AttributeShape,
  AttributeValueType,
  QueryTraceEntry,
  QueryResult,
} from './store/eav-store.js';

// Kernel persistence types
export type {
  KernelOp,
  KernelOpKind,
  KernelBackend,
} from './persist/backend.js';

// Kernel middleware types
export type {
  KernelMiddleware,
  MiddlewareContext,
  OpMiddlewareNext,
} from './kernel/middleware.js';

// SQLite backend
export { SqliteKernelBackend } from './persist/sqlite-backend.js';

// Pure-WASM SQLite backend (sql.js) for Node-without-Bun / WebContainer / browser
export { SqlJsKernelBackend } from './persist/sqljs-backend.js';
export type { SqlJsKernelBackendOptions } from './persist/sqljs-backend.js';

// Runtime-selecting backend factory
export { createKernelBackend } from './persist/factory.js';
export type { CreateKernelBackendOptions } from './persist/factory.js';

// ADR 0021: canonical op hashing
export {
  verifyOpHash,
  hashKernelOp,
  canonicalOpBody,
  canonicalOpBodyFromOp,
  OP_PREIMAGE_VERSION,
  PROVENANCE,
} from './persist/canonical-op.js';
export type {
  OpProvenance,
  OpHeader,
  OpPayloadInput,
  VerifyResult,
} from './persist/canonical-op.js';

// Query engine
export {
  QueryEngine,
  parseQuery,
  parseRule,
  parseSimple,
  DatalogRuntime,
} from './query/index.js';
export type {
  Query,
  Pattern,
  FactPattern,
  LinkPattern,
  Term,
  Variable,
  Literal,
  Filter,
  FilterOp,
  Aggregate,
  OrderBy,
  Bindings,
  DatalogRule,
} from './query/index.js';

// Ontology system
export {
  OntologyRegistry,
  validateEntity,
  validateStore,
  createValidationMiddleware,
  effectiveFieldSync,
  filterDurableAttributes,
  findSchemaForType,
  RealtimeFieldError,
  EntityConflictError,
  CORE_ONTOLOGY,
  CORE_VERSION,
  integrationEntityId,
  KNOWN_INTEGRATION_PROVIDERS,
} from './ontology/index.js';
export {
  teamOntology,
  agentOntology,
  builtinOntologies,
} from './ontology/index.js';
export type {
  AttrType,
  AttributeDef,
  FieldSyncTier,
  RelationDef,
  EntityDef,
  OntologySchema,
  ValidationError,
  ValidationResult,
} from './ontology/index.js';

// LLM (DevTools bridge)
export { createDevtoolsLLMProvider } from '../llm/devtools-provider.js';
export type {
  DevtoolsBackend,
  DevtoolsLLMProviderOptions,
} from '../llm/devtools-provider.js';

// Agent system
export { AgentHarness } from './agents/index.js';
export {
  configureAgentHarness,
  ensureReaderAgent,
  isLlmConfigured,
  resolveLlmOptionsFromEnv,
  DEFAULT_READER_AGENT_ID,
  registerTypedGraphTools,
  listEntitiesFiltered,
  entityView,
  LIST_ENTITIES_SCHEMA,
  GET_ENTITY_SCHEMA,
} from './agents/index.js';
export type {
  ConfiguredHarness,
  ConfigureAgentHarnessOptions,
} from './agents/index.js';
export type {
  AgentDef,
  ToolDef,
  ToolHandler,
  ToolResult,
  AgentRun,
  DecisionTrace,
  RunStatus,
  AgentHarnessConfig,
  ListEntitiesInput,
  GetEntityInput,
  TypedGraphToolIds,
} from './agents/index.js';

// Plugin system
export { PluginRegistry, EventBus } from './plugins/index.js';
export type {
  PluginDef,
  PluginContext,
  PluginManifest,
  EventCallback,
  EventHandler,
  WellKnownEvent,
  WorkspaceConfig,
} from './plugins/index.js';

// Expression evaluation (ontology formula fields)
export {
  ExprEvaluator,
  evalExpr,
  evaluateRollup,
  collectRollupRelatedIds,
  projectRelationFields,
} from './computation/index.js';
export type { EvalContext, RollupEvalContext } from './computation/index.js';

// Kernel middleware boot helpers
export { attachStandardMiddleware, buildOntologyIndex } from './kernel/boot-middleware.js';
export type { StandardMiddlewareOptions } from './kernel/boot-middleware.js';
export { createLogicMiddleware } from './kernel/logic-middleware.js';
export type { LogicMiddlewareConfig } from './kernel/logic-middleware.js';
export {
  AGENT_GRANT_TYPE,
  createSecurityMiddleware,
  loadAgentGrants,
} from './kernel/security-middleware.js';
export type {
  Capability,
  Permission,
  SecurityMiddlewareConfig,
} from './kernel/security-middleware.js';

// TrellisKernel — generic graph kernel
export { TrellisKernel } from './kernel/trellis-kernel.js';
export type {
  KernelConfig,
  MutateResult,
  EntityRecord,
} from './kernel/trellis-kernel.js';
