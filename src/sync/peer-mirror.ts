/**
 * A read-only copy of another machine's store (ADR 0060 decision 5, ADR 0072 §3).
 *
 * Every store counts its own issue numbers, and the number is the entity id, so
 * applying a peer's ops to the local store merges its TRL-1 into ours. A pull
 * lands here instead: one store per endpoint, in `.trellis/mirrors/<endpoint id>/`.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TrellisVcsEngine } from '../engine.js';
import { peerKeyResolver } from '../identity/index.js';

const ENDPOINT_ID = /^[0-9a-f]{64}$/;

export interface PeerMirrorRecord {
  endpointId: string;
  /** What the person calls this machine here. */
  name: string;
  pulledAt?: string;
  /**
   * The peer's head after a pull that took everything. Absent when an op was
   * refused, so the next pull starts over and can take it once it is trusted.
   */
  cursor?: string;
}

const mirrorsDir = (rootPath: string) => join(rootPath, '.trellis', 'mirrors');
const recordPath = (rootPath: string, id: string) => join(mirrorsDir(rootPath), id, 'mirror.json');

function writeJson(path: string, value: unknown): void {
  const draft = `${path}.${process.pid}.tmp`;
  writeFileSync(draft, JSON.stringify(value, null, 2));
  renameSync(draft, path);
}

export function listPeerMirrors(rootPath: string): PeerMirrorRecord[] {
  if (!existsSync(mirrorsDir(rootPath))) return [];
  return readdirSync(mirrorsDir(rootPath))
    .filter((id) => ENDPOINT_ID.test(id) && existsSync(recordPath(rootPath, id)))
    .map((id) => JSON.parse(readFileSync(recordPath(rootPath, id), 'utf-8')) as PeerMirrorRecord)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** By name, or by the start of an endpoint id. */
export function findPeerMirror(rootPath: string, which: string): PeerMirrorRecord {
  const all = listPeerMirrors(rootPath);
  const named = all.filter((m) => m.name === which);
  const found = named.length > 0 ? named : all.filter((m) => which && m.endpointId.startsWith(which));
  if (found.length === 1) return found[0]!;
  throw new Error(
    found.length > 1
      ? `'${which}' matches ${found.length} copies; use more of the endpoint id.`
      : `No copy of '${which}' here. Copies: ${all.map((m) => m.name).join(', ') || 'none'}.`,
  );
}

export function savePeerMirror(rootPath: string, record: PeerMirrorRecord): void {
  writeJson(recordPath(rootPath, record.endpointId), record);
}

/** Open a peer's copy, making it on first use. Only `integrateOps` can write to it. */
export function openPeerMirror(
  rootPath: string,
  endpointId: string,
  name?: string,
): { engine: TrellisVcsEngine; record: PeerMirrorRecord } {
  // The id becomes a folder name.
  if (!ENDPOINT_ID.test(endpointId)) throw new Error(`Not an endpoint id: ${endpointId.slice(0, 80)}`);
  const known = listPeerMirrors(rootPath);
  const existing = known.find((m) => m.endpointId === endpointId);
  const record = { ...existing, endpointId, name: name ?? existing?.name ?? endpointId.slice(0, 8) };
  if (known.some((m) => m.name === record.name && m.endpointId !== endpointId)) {
    throw new Error(`Another machine's copy is already called '${record.name}'. Choose a different name.`);
  }

  const root = join(mirrorsDir(rootPath), endpointId);
  const config = join(root, '.trellis', 'config.json');
  if (!existsSync(config)) {
    mkdirSync(join(root, '.trellis'), { recursive: true });
    writeJson(config, {
      rootPath: '@self',
      ignorePatterns: [],
      debounceMs: 300,
      defaultBranch: 'main',
      indexWorkspace: false,
      agentId: 'agent:peer-mirror',
      createdAt: new Date().toISOString(),
      mirrorOf: endpointId,
    });
  }
  if (!existing || existing.name !== record.name) savePeerMirror(rootPath, record);

  const engine = new TrellisVcsEngine({
    rootPath: root,
    agentId: 'agent:peer-mirror',
    // Keys paired in the repo count for its copies too.
    identityResolver: peerKeyResolver(join(rootPath, '.trellis')),
  });
  engine.open();
  return { engine, record };
}
