/**
 * Ontology rollup evaluation — aggregates over graph links or join-entities.
 *
 * Supported aggregations are evaluated as formulas over the shared formula
 * core (ADR 0072 slice 4), so rollups use the same list/number/coercion rules
 * and carry dependency keys for caching/invalidation.
 */

import type { EAVStore, Atom } from '../store/eav-store.js';
import type {
  PropertyValueSpecification,
  RollupConfig,
  SchemaDefinition,
} from '../ontology/types.js';
import { evaluateRollupFormulaTracked } from './formula-runtime.js';

export interface RollupEvalContext {
  store: EAVStore;
  entityId: string;
  schema?: SchemaDefinition;
  getEntityType?: (entityId: string) => string | undefined;
}

export interface RollupTrackedResult {
  value: Atom;
  deps: string[];
}

/** Collect related entity ids for a rollup field. */
export function collectRollupRelatedIds(
  rollup: RollupConfig,
  ctx: RollupEvalContext,
): string[] {
  if (rollup.joinEntity) {
    const { type, foreignKey } = rollup.joinEntity;
    const facts = ctx.store.getFactsByAttribute(foreignKey);
    const ids: string[] = [];
    for (const fact of facts) {
      if (fact.v !== ctx.entityId) continue;
      const typeFacts = ctx.store.getFactsByEntity(fact.e);
      const entityType = typeFacts.find((f) => f.a === 'type')?.v;
      if (entityType === type) ids.push(fact.e);
    }
    return ids;
  }

  const linkAttr = resolveLinkAttribute(rollup.relationProperty, ctx.schema);
  const links = ctx.store.getLinksByEntityAndAttribute(ctx.entityId, linkAttr);
  if (links.length > 0) return links.map((l) => l.e2);

  // Relation fields written through the generic create/update path (collections,
  // ADR 0045) store their value as a plain fact — an id, or an array of ids for
  // cardinality "many" — rather than a graph link. Fall back to reading it
  // directly so rollups work over both representations.
  const fact = ctx.store.getFactsByEntity(ctx.entityId).find((f) => f.a === linkAttr);
  if (fact === undefined) return [];
  const raw = fact.v as unknown;
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string');
  return typeof raw === 'string' && raw ? [raw] : [];
}

function resolveLinkAttribute(
  relationProperty: string,
  schema?: SchemaDefinition,
): string {
  const field = schema?.fields.find((f) => f.name === relationProperty);
  if (field?.valueType === 'relation') return relationProperty;
  return relationProperty;
}

function readTargetValue(
  store: EAVStore,
  entityId: string,
  targetProperty: string,
): Atom | undefined {
  if (targetProperty === 'id') return entityId;
  const facts = store.getFactsByEntity(entityId);
  return facts.find((f) => f.a === targetProperty)?.v;
}

const AGGREGATION_BUILTIN: Record<string, string> = {
  sum: '$sum',
  avg: '$avg',
  min: '$min',
  max: '$max',
  median: '$median',
  mode: '$mode',
};

/** Build the formula expression for a rollup aggregation over related ids. */
export function rollupFormula(rollup: RollupConfig): string {
  if (rollup.aggregation === 'count') return '$count($ids)';
  const fn = AGGREGATION_BUILTIN[rollup.aggregation];
  if (!fn) return '0';
  const property = JSON.stringify(rollup.targetProperty);
  return `${fn}($map($ids, fn($id) => $get($id, ${property})))`;
}

export function evaluateRollupTracked(
  rollup: RollupConfig,
  ctx: RollupEvalContext,
): RollupTrackedResult {
  const related = collectRollupRelatedIds(rollup, ctx);
  const links: Record<string, unknown> = {};
  if (rollup.aggregation !== 'count') {
    for (const id of related) {
      const value = readTargetValue(ctx.store, id, rollup.targetProperty);
      links[id] = {
        [rollup.targetProperty === 'id' ? 'id' : rollup.targetProperty]:
          value === undefined ? null : value,
      };
    }
  }

  const expression = rollupFormula(rollup);
  const { value, deps } = evaluateRollupFormulaTracked(
    expression,
    { ids: related },
    links,
  );

  if (rollup.aggregation === 'count') {
    return { value: typeof value === 'number' ? value : related.length, deps };
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === 'number' && Number.isNaN(value)
  ) {
    return { value: 0, deps };
  }
  return { value: value as Atom, deps };
}

export function evaluateRollup(
  rollup: RollupConfig,
  ctx: RollupEvalContext,
): Atom {
  return evaluateRollupTracked(rollup, ctx).value;
}

/** Project ontology relation fields from graph links onto a binding row. */
export function projectRelationFields(
  binding: Record<string, Atom>,
  schema: SchemaDefinition,
  store: EAVStore,
  entityId: string,
): void {
  for (const field of schema.fields) {
    if (field.valueType !== 'relation' || field.name in binding) continue;

    const links = store.getLinksByEntityAndAttribute(entityId, field.name);
    if (links.length === 0) continue;

    const cardinality = field.relation?.cardinality ?? 'many';
    if (cardinality === 'one') {
      binding[field.name] = links[0]!.e2;
    } else {
      binding[field.name] = links.map((l) => l.e2).join(',');
    }
  }
}

export function findRollupField(
  schema: SchemaDefinition,
  name: string,
): PropertyValueSpecification | undefined {
  return schema.fields.find((f) => f.name === name && f.rollup);
}
