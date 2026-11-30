/**
 * Standard kernel middleware registered at boot (db serve, CLI entity ops).
 */

import type { SchemaDefinition } from '../ontology/types.js';
import type { TrellisKernel } from './trellis-kernel.js';
import { createLogicMiddleware } from './logic-middleware.js';
import { createSchemaMiddleware } from './schema-middleware.js';
import {
  createSecurityMiddleware,
  type SecurityMiddlewareConfig,
} from './security-middleware.js';

/** Options for {@link attachStandardMiddleware}. */
export interface StandardMiddlewareOptions {
  /**
   * Attach the capability security middleware. Opt-in: enabling it with
   * `mode: 'enforce'` (the default) denies every agent that has no grant, so
   * seed grants first (e.g. `trellis agent grant add`) or use
   * `mode: 'incremental'`.
   */
  security?: boolean | Omit<SecurityMiddlewareConfig, 'getStore'>;
}

/** Index schemas by @id, short name, and label for entity-type lookup. */
export function buildOntologyIndex(
  schemas: SchemaDefinition[],
): Map<string, SchemaDefinition> {
  const map = new Map<string, SchemaDefinition>();
  for (const schema of schemas) {
    map.set(schema['@id'], schema);
    const short = schema['@id'].includes(':')
      ? schema['@id'].split(':').pop()!
      : schema['@id'];
    if (short) {
      map.set(short, schema);
      map.set(short.toLowerCase(), schema);
    }
    if (schema.label) {
      map.set(schema.label, schema);
      map.set(schema.label.toLowerCase(), schema);
    }
  }
  return map;
}

/** Register standard post-query enrichment and schema validation middleware. */
export function attachStandardMiddleware(
  kernel: TrellisKernel,
  options: StandardMiddlewareOptions = {},
): void {
  kernel.removeMiddleware('logic-computation');
  kernel.removeMiddleware('schema-validation');
  kernel.removeMiddleware('security');

  // Security runs first so a denied write never reaches validation/enrichment.
  if (options.security) {
    const config =
      typeof options.security === 'object' ? options.security : {};
    kernel.addMiddleware(
      createSecurityMiddleware({
        getStore: () => kernel.getStore(),
        ...config,
      }),
    );
  }

  const getOntologies = () => buildOntologyIndex(kernel.listOntologies());

  kernel.addMiddleware(
    createSchemaMiddleware({
      getOntologies,
      getEntityFacts: (entityId) => kernel.getStore().getFactsByEntity(entityId),
      getFactsByValue: (attribute, value) => kernel.getStore().getFactsByValue(attribute, value),
    }),
  );

  kernel.addMiddleware(
    createLogicMiddleware({
      ontologies: getOntologies(),
      getStore: () => kernel.getStore(),
      getEntityType: (entityId) => kernel.getEntity(entityId)?.type,
    }),
  );
}
