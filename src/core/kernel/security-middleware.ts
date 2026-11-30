/**
 * Security Middleware
 *
 * Capability-based access control. Validates that the agent has permission
 * to perform the requested operation on the target entity.
 */

import type { KernelOp } from '../persist/backend.js';
import type { EAVStore, Fact } from '../store/eav-store.js';
import type {
  KernelMiddleware,
  MiddlewareContext,
  OpMiddlewareNext,
} from './middleware.js';

export type Permission =
  | 'read'
  | 'create'
  | 'update'
  | 'delete'
  | 'link'
  | 'unlink'
  | 'admin';

export interface Capability {
  /** What the capability applies to (entity ID, type, or '*' for all) */
  resource: string;
  /** Permissions granted */
  permissions: Permission[];
}

export interface SecurityMiddlewareConfig {
  /**
   * Static agent ID to capabilities map. Useful for tests and embedders that
   * seed policy at construction time.
   */
  capabilities?: Map<string, Capability[]>;
  /** Default capabilities for agents with no static or persisted grants */
  defaultCapabilities?: Capability[];
  /** If true, blocks operations without explicit grants. If false, allows by default. */
  strict?: boolean;
  /**
   * How agents with no matching grant are treated.
   *
   * - `'enforce'` (default): deny. Every agent needs a grant.
   * - `'incremental'`: allow. Only agents that have at least one grant are
   *   constrained, which lets a policy be rolled out one agent at a time.
   */
  mode?: 'enforce' | 'incremental';
  /**
   * Live store used to load persisted `trellis:AgentGrant` entities on every
   * op. Grants are merged with `capabilities`, so they survive restarts
   * without the caller re-seeding a map.
   */
  getStore?: () => EAVStore;
}

/** Entity type for a persisted capability grant. */
export const AGENT_GRANT_TYPE = 'trellis:AgentGrant';

/** Short type name accepted by `createEntity` / schema resolution. */
const AGENT_GRANT_SHORT_TYPE = 'AgentGrant';

const VALID_PERMISSIONS: ReadonlySet<string> = new Set<Permission>([
  'read',
  'create',
  'update',
  'delete',
  'link',
  'unlink',
  'admin',
]);

function lastFact(facts: Fact[], attribute: string): Fact | undefined {
  const matches = facts.filter((fact) => fact.a === attribute);
  return matches[matches.length - 1];
}

function parsePermissions(value: unknown): Permission[] {
  let values: unknown[];
  if (Array.isArray(value)) {
    values = value;
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return [];
    if (text.startsWith('[')) {
      try {
        const parsed = JSON.parse(text);
        values = Array.isArray(parsed) ? parsed : [];
      } catch {
        values = text.split(',');
      }
    } else {
      values = text.split(',');
    }
  } else {
    return [];
  }

  return values
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item): item is Permission => VALID_PERMISSIONS.has(item));
}

function grantAgentId(store: EAVStore, grantId: string, facts: Fact[]): string | undefined {
  const fact = lastFact(facts, 'agent')?.v;
  if (typeof fact === 'string' && fact) return fact;
  return store.getLinksByEntityAndAttribute(grantId, 'agent')[0]?.e2;
}

/**
 * Load persisted `trellis:AgentGrant` entities into the middleware's
 * `agentId -> Capability[]` shape.
 *
 * Disabled (`enabled: false`) and expired (`expiresAt` in the past) grants are
 * skipped. Malformed rows are ignored rather than throwing, so a bad grant
 * cannot lock the whole graph; schema validation is the write-time guard.
 */
export function loadAgentGrants(store: EAVStore): Map<string, Capability[]> {
  const result = new Map<string, Capability[]>();
  const grantIds = new Set(
    [
      ...store.getFactsByValue('type', AGENT_GRANT_TYPE),
      ...store.getFactsByValue('type', AGENT_GRANT_SHORT_TYPE),
    ].map((fact) => fact.e),
  );
  const now = Date.now();

  for (const grantId of grantIds) {
    const facts = store.getFactsByEntity(grantId);
    if (lastFact(facts, 'enabled')?.v === false) continue;

    const expiresAt = lastFact(facts, 'expiresAt')?.v;
    if (typeof expiresAt === 'string') {
      const timestamp = Date.parse(expiresAt);
      if (Number.isFinite(timestamp) && timestamp <= now) continue;
    }

    const agentId = grantAgentId(store, grantId, facts);
    const resource = lastFact(facts, 'resource')?.v;
    const permissions = parsePermissions(lastFact(facts, 'permissions')?.v);
    if (!agentId || typeof resource !== 'string' || !resource || permissions.length === 0) {
      continue;
    }

    const capabilities = result.get(agentId) ?? [];
    capabilities.push({ resource, permissions });
    result.set(agentId, capabilities);
  }

  return result;
}

export function createSecurityMiddleware(
  config: SecurityMiddlewareConfig,
): KernelMiddleware {
  const strict = config.strict ?? false;
  const defaultCaps = config.defaultCapabilities ?? [];

  return {
    name: 'security',

    async handleOp(
      op: KernelOp,
      ctx: MiddlewareContext,
      next: OpMiddlewareNext,
    ): Promise<void> {
      const agentId = ctx.agentId;
      if (!agentId) {
        if (strict) {
          throw new Error('No agent ID in context — operation denied');
        }
        return next(op, ctx);
      }

      // Merge static and persisted grants. Defaults apply only when the agent
      // has no grant entry at all (matching the original `?? defaultCaps`
      // semantics for an explicitly-empty entry).
      const persisted = config.getStore
        ? loadAgentGrants(config.getStore()).get(agentId)
        : undefined;
      const hasStatic = config.capabilities?.has(agentId) ?? false;
      const capabilities =
        hasStatic || persisted
          ? [...(config.capabilities?.get(agentId) ?? []), ...(persisted ?? [])]
          : defaultCaps;

      // Determine what permission is needed based on op kind
      const requiredPermission = getRequiredPermission(op);
      if (!requiredPermission) {
        // Not a mutation that requires permission
        return next(op, ctx);
      }

      // Incremental rollout: an agent with no grant at all stays unrestricted.
      // `enforce` (default) fails closed for unlisted agents.
      if (
        !hasStatic &&
        !persisted &&
        capabilities.length === 0 &&
        (config.mode ?? 'enforce') === 'incremental'
      ) {
        return next(op, ctx);
      }

      // Check entity IDs involved in this operation
      const entityIds = getEntityIdsFromOp(op);

      for (const entityId of entityIds) {
        const hasPermission = capabilities.some((cap) => {
          // `admin` is a superset of every operation on its resource.
          const permitted =
            cap.permissions.includes(requiredPermission) ||
            cap.permissions.includes('admin');
          if (!permitted) return false;

          // Wildcard matches everything
          if (cap.resource === '*') {
            return true;
          }
          // Exact match
          if (cap.resource === entityId) {
            return true;
          }
          // Type match (e.g., "type:Project")
          if (cap.resource.startsWith('type:')) {
            const type = cap.resource.slice(5);
            // Check if entity has this type
            const typeFact = op.facts?.find(
              (f) => f.e === entityId && f.a === 'type',
            );
            return typeFact?.v === type;
          }
          return false;
        });

        if (!hasPermission) {
          throw new Error(
            `Permission denied: agent ${agentId} lacks ${requiredPermission} on ${entityId}`,
          );
        }
      }

      return next(op, ctx);
    },
  };
}

function getRequiredPermission(op: KernelOp): Permission | null {
  const kind = op.kind.toLowerCase();

  if (kind.includes('delete')) return 'delete';
  if (kind.includes('addlink') || kind.includes('link')) return 'link';
  if (kind.includes('dellink') || kind.includes('unlink')) return 'unlink';
  if (kind.includes('addfacts') || kind.includes('create')) {
    // Check if this is a create or update
    const hasType = op.facts?.some((f) => f.a === 'type');
    if (hasType) {
      // Could be create or update — check if entity exists
      // For simplicity, assume addfacts with type is create
      return 'create';
    }
    return 'update';
  }

  return null;
}

function getEntityIdsFromOp(op: KernelOp): string[] {
  const ids = new Set<string>();

  if (op.facts) {
    for (const fact of op.facts) {
      ids.add(fact.e);
    }
  }

  if (op.deleteFacts) {
    for (const fact of op.deleteFacts) {
      ids.add(fact.e);
    }
  }

  if (op.links) {
    for (const link of op.links) {
      ids.add(link.e1);
      ids.add(link.e2);
    }
  }

  if (op.deleteLinks) {
    for (const link of op.deleteLinks) {
      ids.add(link.e1);
      ids.add(link.e2);
    }
  }

  return Array.from(ids);
}
