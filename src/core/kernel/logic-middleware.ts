/**
 * Logic Middleware
 *
 * Evaluates computed fields (formula, rollup, ai_generated) after queries.
 * Projects ontology relation fields from graph links.
 * Runs post-query to enrich EQL binding rows with computed values.
 */

import type { Atom } from '../store/eav-store.js';
import type { EAVStore } from '../store/eav-store.js';
import type { QueryResult } from '../query/engine.js';
import {
  evaluateKernelFormulaTracked,
  formulaValueToAtom,
} from '../computation/formula-runtime.js';
import { evaluateRollupTracked, projectRelationFields } from '../computation/rollup.js';
import type { KernelMiddleware, MiddlewareContext } from './middleware.js';
import type { SchemaDefinition } from '../ontology/types.js';

export interface LogicMiddlewareConfig {
  ontologies: Map<string, SchemaDefinition>;
  /** Graph store for rollups and relation projection. */
  getStore?: () => EAVStore;
  /** Resolve entity type from id when bindings omit an explicit type. */
  getEntityType?: (entityId: string) => string | undefined;
  /** Optional AI function for ai_generated fields */
  generateAiField?: (
    prompt: string,
    context: Record<string, unknown>,
  ) => Promise<string>;
}

/**
 * Creates a logic middleware that enriches query results with computed fields.
 * This middleware hooks into queries, not mutations.
 */
export function createLogicMiddleware(
  config: LogicMiddlewareConfig,
): KernelMiddleware {
  return {
    name: 'logic-computation',

    handleQuery(
      query: unknown,
      ctx: MiddlewareContext,
      next: (...args: unknown[]) => unknown,
    ) {
      const result = next(query) as QueryResult | undefined;

      if (result && Array.isArray(result.bindings)) {
        const store = resolveStore(config, ctx);
        const deps = new Set(result.deps ?? []);
        for (const binding of result.bindings) {
          for (const dep of enrichBinding(binding, config, store)) deps.add(dep);
        }
        if (deps.size > 0) result.deps = [...deps];
      }

      return result;
    },
  };
}

function resolveStore(
  config: LogicMiddlewareConfig,
  ctx: MiddlewareContext,
): EAVStore | undefined {
  if (config.getStore) return config.getStore();
  return ctx.store as EAVStore | undefined;
}

function enrichBinding(
  binding: Record<string, Atom>,
  config: LogicMiddlewareConfig,
  store: EAVStore | undefined,
): string[] {
  const deps: string[] = [];
  const row = binding as Record<string, unknown>;
  const type = resolveEntityType(binding, config);
  if (!type) return deps;

  const schema = config.ontologies.get(type);
  if (!schema) return deps;

  const entityId = findEntityId(binding);
  if (store && entityId) {
    projectRelationFields(binding, schema, store, entityId);
  }

  for (const field of schema.fields) {
    if (!(field.computed || field.formula || field.rollup || field.aiGenerated))
      continue;

    const fieldName = field.name;
    if (fieldName in binding) continue;

    if (field.formula) {
      const tracked = evaluateKernelFormulaTracked(field.formula, row);
      deps.push(...tracked.deps);
      binding[fieldName] = formulaValueToAtom(tracked.value);
      row[fieldName] = binding[fieldName];
    }

    if (field.rollup && store && entityId) {
      const tracked = evaluateRollupTracked(field.rollup, {
        store,
        entityId,
        schema,
        getEntityType: config.getEntityType,
      });
      deps.push(...tracked.deps);
      binding[fieldName] = tracked.value;
      row[fieldName] = binding[fieldName];
    }

    if (field.aiGenerated && config.generateAiField) {
      const prompt = field.aiGenerated.prompt.replace(
        /\{\{(\w+)\}\}/g,
        (_, key) => String(row[key] ?? ''),
      );
      config
        .generateAiField(prompt, row)
        .then((value) => {
          binding[fieldName] = value;
        })
        .catch(() => {
          binding[fieldName] = '';
        });
    }
  }
  return deps;
}

function resolveEntityType(
  binding: Record<string, Atom>,
  config: LogicMiddlewareConfig,
): string | undefined {
  const explicit = binding.type;
  if (typeof explicit === 'string' && explicit.length > 0) return explicit;

  const entityId = findEntityId(binding);
  if (entityId && config.getEntityType) {
    return config.getEntityType(entityId);
  }

  return undefined;
}

function findEntityId(binding: Record<string, Atom>): string | undefined {
  for (const value of Object.values(binding)) {
    if (typeof value === 'string' && value.includes(':')) return value;
  }
  return undefined;
}
