/**
 * Peer sync CLI — pairwise Iroh sync (ADR 0060).
 *
 *   trellis sync ticket            print this repo's stable endpoint id + ticket
 *   trellis sync serve [--timeout]  bind an endpoint, print the ticket, serve ops
 *   trellis sync pull --ticket <t>  connect to a peer and pull its ops
 *
 * Pairwise pull is the first shape (ADR 0060 §2): one peer pulls, the other
 * serves. Discovery is manual ticket exchange (§4); a rendezvous is deferred.
 * Endpoint identity is derived from the repo's identity so tickets survive
 * boots (§3). Integration runs through the engine + SyncEngine gates (§5).
 */

import { Command } from 'commander';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { TrellisVcsEngine } from '../engine.js';
import { IrohSyncTransport } from '../sync/iroh-transport.js';
import {
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_BATCH_OPS,
} from '../sync/sync-engine.js';
import { TrellisVcsSyncPeer } from '../sync/vcs-sync-peer.js';
import { resolveRepoRoot } from './repo-path.js';

/**
 * Stable 32-byte Iroh secret key for this repo. Derived from the repo identity
 * when present (survives clones/renames), else the resolved root path.
 */
function deriveSecretKey(rootPath: string): number[] {
  let seed = `trellis-iroh-sync/v1:${rootPath}`;
  const idPath = join(rootPath, '.trellis', 'identity.json');
  if (existsSync(idPath)) {
    try {
      const id = JSON.parse(readFileSync(idPath, 'utf-8')) as { did?: string };
      if (id?.did) seed = `trellis-iroh-sync/v1:${id.did}`;
    } catch {
      /* fall back to rootPath */
    }
  }
  return [...createHash('sha256').update(seed).digest()];
}

/** Open the repo's engine with ops loaded (the constructor does not load — ADR 0060). */
function openEngine(rootPath: string): TrellisVcsEngine {
  const engine = new TrellisVcsEngine({ rootPath, agentId: 'agent:sync-cli' });
  engine.open();
  return engine;
}

function countRejected(r: unknown): number {
  const rejected = (r as { rejected?: unknown })?.rejected;
  if (Array.isArray(rejected)) return rejected.length;
  return typeof rejected === 'number' ? rejected : 0;
}

export function registerPeerSyncCommands(program: Command): void {
  const sync = program
    .command('wire')
    .description('Peer wire — pairwise Iroh sync (ADR 0060)');

  sync
    .command('ticket')
    .description("Print this repo's stable Iroh endpoint id and shareable ticket")
    .action(async () => {
      const rootPath = resolveRepoRoot();
      const transport = await IrohSyncTransport.create({
        secretKey: deriveSecretKey(rootPath),
      });
      console.log(`endpoint ${transport.localId()}`);
      console.log(`ticket   ${transport.ticket()}`);
      await transport.close();
    });

  sync
    .command('serve')
    .description('Bind an endpoint, print the ticket, and serve ops to peers')
    .option('--timeout <seconds>', 'Serve for this many seconds (0 = until interrupted)', '120')
    .option('--max-ops <count>', 'Max ops per wire page', String(DEFAULT_MAX_BATCH_OPS))
    .option('--max-bytes <bytes>', 'Max byte budget per wire page', String(DEFAULT_MAX_BATCH_BYTES))
    .action(async (opts: { timeout: string; maxOps: string; maxBytes: string }) => {
      const rootPath = resolveRepoRoot();
      const engine = openEngine(rootPath);
      const transport = await IrohSyncTransport.create({
        secretKey: deriveSecretKey(rootPath),
      });
      new TrellisVcsSyncPeer({
        peerId: transport.localId(),
        engine,
        transport,
        maxBatchOps: Number(opts.maxOps),
        maxBatchBytes: Number(opts.maxBytes),
        onIntegrate: (r) => {
          console.log(`integrated applied=${r.applied} rejected=${countRejected(r)}`);
        },
      });

      console.log(`endpoint ${transport.localId()}`);
      console.log(`ticket   ${transport.ticket()}`);
      console.log(`serving ${engine.getOpCount()} ops`);

      const stop = async () => {
        await transport.close();
        process.exit(0);
      };
      const seconds = Number(opts.timeout);
      if (seconds > 0) setTimeout(stop, seconds * 1000);
      process.on('SIGINT', stop);
      await new Promise(() => {});
    });

  sync
    .command('pull')
    .description("Connect to a peer ticket and pull its ops into this repo")
    .requiredOption('--ticket <ticket>', 'Peer ticket (from `trellis sync ticket` / `serve`)')
    .option('--peer-id <id>', 'Peer endpoint id (defaults to endpoint id inside --ticket)')
    .option('--timeout <seconds>', 'Max seconds to wait for paginated convergence', '60')
    .option('--max-ops <count>', 'Max ops per wire page', String(DEFAULT_MAX_BATCH_OPS))
    .option('--max-bytes <bytes>', 'Max byte budget per wire page', String(DEFAULT_MAX_BATCH_BYTES))
    .action(async (opts: { ticket: string; peerId?: string; timeout: string; maxOps: string; maxBytes: string }) => {
      const rootPath = resolveRepoRoot();
      const engine = openEngine(rootPath);
      const before = engine.getOpCount();

      const transport = await IrohSyncTransport.create({
        secretKey: deriveSecretKey(rootPath),
      });
      let applied = 0;
      let rejected = 0;
      let unattributed = 0;
      const reasons = new Map<string, number>();
      const maxBatchOps = Number(opts.maxOps);
      const maxBatchBytes = Number(opts.maxBytes);
      const peer = new TrellisVcsSyncPeer({
        peerId: transport.localId(),
        engine,
        transport,
        maxBatchOps,
        maxBatchBytes,
        onIntegrate: (r) => {
          applied += r.applied;
          rejected += countRejected(r);
          unattributed += r.unattributed.length;
          for (const x of r.rejected) {
            reasons.set(x.reason, (reasons.get(x.reason) ?? 0) + 1);
          }
        },
      });

      const peerId = opts.peerId ?? IrohSyncTransport.endpointIdFromTicket(opts.ticket);
      await transport.connectToPeer(opts.ticket, peerId, peerId);
      console.log(`endpoint ${transport.localId()}`);
      console.log(`pulling from ${peerId}`);

      let exitCode = 0;
      try {
        const result = await peer.pullPaginated(peerId, {
          maxOps: maxBatchOps,
          maxBytes: maxBatchBytes,
          timeoutMs: Number(opts.timeout) * 1000,
        });
        console.log(
          `pages ${result.pull.pages} received ${result.pull.opsReceived}` +
            (result.pull.remoteTotalOps !== undefined ? `/${result.pull.remoteTotalOps}` : '') +
            (result.pull.abortedReason ? ` (aborted: ${result.pull.abortedReason})` : ''),
        );
        // Scripts read the exit code: a pull that left ops behind did not succeed.
        if (result.pull.abortedReason || rejected > 0) exitCode = 1;
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        exitCode = 1;
      }

      const after = engine.getOpCount();
      console.log(`applied ${applied} rejected ${rejected}`);
      for (const [reason, n] of reasons) console.log(`  ${reason} ${n}`);
      if (reasons.has('unknown-signer')) {
        console.log("  peer's signing key is unknown here; pair the device first (trellis pair)");
      }
      if (unattributed > 0) console.log(`unattributed ${unattributed} (unsigned)`);
      console.log(`ops ${before} -> ${after}`);
      await transport.close();
      process.exit(exitCode);
    });
}
