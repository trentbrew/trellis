import { describe, expect, test, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { TrellisKernel } from '../../src/core/kernel/trellis-kernel.js';
import { SqlJsKernelBackend } from '../../src/core/persist/sqljs-backend.js';
import {
  AGENT_GRANT_TYPE,
  createSecurityMiddleware,
  loadAgentGrants,
} from '../../src/core/kernel/security-middleware.js';
import type { SchemaDefinition } from '../../src/core/ontology/types.js';

const docOntology: SchemaDefinition = {
  '@id': 'schema:Doc',
  '@type': 'trellis:Schema',
  version: '1.0.0',
  tier: 'user',
  label: 'Doc',
  fields: [{ name: 'title', valueType: 'title' }],
};

async function newKernel(dbPath: string): Promise<TrellisKernel> {
  const backend = await SqlJsKernelBackend.create({ dbPath, autoFlushEvery: 0 });
  const kernel = new TrellisKernel({
    backend,
    agentId: 'seed',
  });
  kernel.boot();
  kernel.createOntology(docOntology);
  return kernel;
}

async function seedGrant(
  kernel: TrellisKernel,
  id: string,
  attributes: Record<string, unknown>,
  linkAgent?: string,
  type: string = AGENT_GRANT_TYPE,
): Promise<void> {
  await kernel.createEntity(
    id,
    type,
    { name: id.split(':').pop(), ...attributes },
    linkAgent ? [{ attribute: 'agent', targetEntityId: linkAgent }] : undefined,
    { agentId: 'seed' },
  );
}

describe('persisted agent grants', () => {
  let tmpDir: string;
  let dbPath: string;
  let kernel: TrellisKernel;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), `trellis-security--${process.pid}-${Date.now().toString(36)}`));
    dbPath = join(tmpDir, 'test.db');
    kernel = await newKernel(dbPath);
  });

  afterEach(() => {
    kernel.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('loadAgentGrants reads array, JSON-string, link relation, and skips inactive grants', async () => {
    await seedGrant(kernel, 'grant:writer-doc', {
      agent: 'agent:writer',
      resource: 'type:Doc',
      permissions: ['create', 'update'],
    });
    await seedGrant(kernel, 'grant:reader-doc', {
      agent: 'agent:reader',
      resource: 'doc:1',
      permissions: '["read","update"]',
    });
    await seedGrant(
      kernel,
      'grant:linked-doc',
      { resource: '*', permissions: ['read'] },
      'agent:linked',
    );
    await seedGrant(
      kernel,
      'grant:short-type',
      { agent: 'agent:short', resource: '*', permissions: ['read'] },
      undefined,
      'AgentGrant',
    );
    await seedGrant(kernel, 'grant:off', {
      agent: 'agent:off',
      resource: '*',
      permissions: ['read'],
      enabled: false,
    });
    await seedGrant(kernel, 'grant:expired', {
      agent: 'agent:expired',
      resource: '*',
      permissions: ['read'],
      expiresAt: '2000-01-01T00:00:00.000Z',
    });

    const loaded = loadAgentGrants(kernel.getStore());

    expect(loaded.get('agent:writer')).toEqual([
      { resource: 'type:Doc', permissions: ['create', 'update'] },
    ]);
    expect(loaded.get('agent:reader')).toEqual([
      { resource: 'doc:1', permissions: ['read', 'update'] },
    ]);
    expect(loaded.get('agent:linked')).toEqual([{ resource: '*', permissions: ['read'] }]);
    expect(loaded.get('agent:short')).toEqual([{ resource: '*', permissions: ['read'] }]);
    expect(loaded.has('agent:off')).toBe(false);
    expect(loaded.has('agent:expired')).toBe(false);
  });

  test('enforces a persisted grant and keeps it across a restart', async () => {
    await seedGrant(kernel, 'grant:writer-doc', {
      agent: 'agent:writer',
      resource: 'type:Doc',
      permissions: ['create', 'update'],
    });
    kernel.addMiddleware(
      createSecurityMiddleware({ getStore: () => kernel.getStore() }),
    );

    await expect(
      kernel.createEntity('doc:1', 'Doc', { title: 'Hello' }, undefined, {
        agentId: 'agent:writer',
      }),
    ).resolves.toBeDefined();

    await expect(
      kernel.createEntity('doc:2', 'Doc', { title: 'Nope' }, undefined, {
        agentId: 'agent:other',
      }),
    ).rejects.toThrow(/Permission denied/);

    // Restart with the same backend: the grant must still be enforced.
    kernel.close();
    kernel = await newKernel(dbPath);
    kernel.addMiddleware(
      createSecurityMiddleware({ getStore: () => kernel.getStore() }),
    );

    await expect(
      kernel.createEntity('doc:3', 'Doc', { title: 'After restart' }, undefined, {
        agentId: 'agent:writer',
      }),
    ).resolves.toBeDefined();
    await expect(
      kernel.createEntity('doc:4', 'Doc', { title: 'Denied' }, undefined, {
        agentId: 'agent:other',
      }),
    ).rejects.toThrow(/Permission denied/);
  });

  test('wildcard and type resources match, but a different type does not', async () => {
    await seedGrant(kernel, 'grant:writer-all', {
      agent: 'agent:writer',
      resource: '*',
      permissions: ['create'],
    });
    await seedGrant(kernel, 'grant:reader-doc', {
      agent: 'agent:reader',
      resource: 'type:Doc',
      permissions: ['create'],
    });
    kernel.addMiddleware(
      createSecurityMiddleware({ getStore: () => kernel.getStore() }),
    );

    await expect(
      kernel.createEntity('doc:1', 'Doc', { title: 'Hello' }, undefined, {
        agentId: 'agent:writer',
      }),
    ).resolves.toBeDefined();
    await expect(
      kernel.createEntity('doc:2', 'Doc', { title: 'Hello' }, undefined, {
        agentId: 'agent:reader',
      }),
    ).resolves.toBeDefined();
    await expect(
      kernel.createEntity('tool:1', 'Tool', { name: 'search' }, undefined, {
        agentId: 'agent:reader',
      }),
    ).rejects.toThrow(/Permission denied/);
  });


  test('admin implies every permission on its resource', async () => {
    await seedGrant(kernel, 'grant:admin', {
      agent: 'agent:admin',
      resource: '*',
      permissions: ['admin'],
    });
    kernel.addMiddleware(
      createSecurityMiddleware({ getStore: () => kernel.getStore() }),
    );

    await expect(
      kernel.createEntity('doc:1', 'Doc', { title: 'Hello' }, undefined, {
        agentId: 'agent:admin',
      }),
    ).resolves.toBeDefined();
    await expect(
      kernel.deleteEntity('doc:1', { agentId: 'agent:admin' }),
    ).resolves.toBeDefined();
  });

  test('incremental mode leaves agents without a grant unrestricted', async () => {
    await seedGrant(kernel, 'grant:limited', {
      agent: 'agent:limited',
      resource: 'type:Doc',
      permissions: ['create'],
    });
    kernel.addMiddleware(
      createSecurityMiddleware({
        getStore: () => kernel.getStore(),
        mode: 'incremental',
      }),
    );

    await expect(
      kernel.createEntity('doc:1', 'Doc', { title: 'Hello' }, undefined, {
        agentId: 'agent:limited',
      }),
    ).resolves.toBeDefined();
    await expect(
      kernel.createEntity('tool:1', 'Tool', { name: 'search' }, undefined, {
        agentId: 'agent:limited',
      }),
    ).rejects.toThrow(/Permission denied/);
    // No grant -> unrestricted under incremental rollout.
    await expect(
      kernel.createEntity('tool:2', 'Tool', { name: 'search' }, undefined, {
        agentId: 'agent:unlisted',
      }),
    ).resolves.toBeDefined();
  });

  test('still accepts a static capabilities map', async () => {
    kernel.addMiddleware(
      createSecurityMiddleware({
        capabilities: new Map([
          ['agent:static', [{ resource: 'type:Doc', permissions: ['create'] }]],
        ]),
      }),
    );

    await expect(
      kernel.createEntity('doc:1', 'Doc', { title: 'Hello' }, undefined, {
        agentId: 'agent:static',
      }),
    ).resolves.toBeDefined();
    await expect(
      kernel.createEntity('doc:2', 'Doc', { title: 'Nope' }, undefined, {
        agentId: 'agent:other',
      }),
    ).rejects.toThrow(/Permission denied/);
  });
});
