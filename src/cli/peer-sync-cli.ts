/**
 * Peer sync CLI — pairwise Iroh sync (ADR 0060).
 *
 *   trellis wire ticket            print this repo's stable endpoint id + ticket
 *   trellis wire serve [--timeout]  bind an endpoint, print the ticket, serve ops
 *   trellis wire pull --ticket <t>  bring this machine's copy of a peer up to date
 *   trellis wire copies [name]      list the copies, or one copy's issues
 *
 * Pairwise pull is the first shape (ADR 0060 §2): one peer pulls, the other
 * serves. Discovery is manual ticket exchange (§4); a rendezvous is deferred.
 * The endpoint key is kept per store so tickets survive boots (§3). Pulled ops
 * pass the engine + SyncEngine gates into a read-only copy of that machine's
 * store, never into this one (§5, ADR 0072 §3).
 */

import chalk from 'chalk';
import { Command } from 'commander';
import { join } from 'node:path';
import { TrellisVcsEngine } from '../engine.js';
import { IrohSyncTransport } from '../sync/iroh-transport.js';
import {
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_BATCH_OPS,
} from '../sync/sync-engine.js';
import { TrellisVcsSyncPeer } from '../sync/vcs-sync-peer.js';
import {
  findPeerMirror,
  listPeerMirrors,
  openPeerMirror,
  savePeerMirror,
} from '../sync/peer-mirror.js';
import { mayRead, wireProof } from '../sync/wire-access.js';
import { wireSecretKey } from '../sync/wire-key.js';
import { formatIssueList } from '../format/index.js';
import { resolveRepoRoot } from './repo-path.js';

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
        secretKey: wireSecretKey(rootPath),
      });
      console.log(`endpoint ${transport.localId()}`);
      console.log(`ticket   ${transport.ticket()}`);
      await transport.close();
    });

  sync
    .command('serve')
    .description('Bind an endpoint, print the ticket, and serve ops to your approved devices')
    .option('--timeout <seconds>', 'Serve for this many seconds (0 = until interrupted)', '120')
    .option('--max-ops <count>', 'Max ops per wire page', String(DEFAULT_MAX_BATCH_OPS))
    .option('--max-bytes <bytes>', 'Max byte budget per wire page', String(DEFAULT_MAX_BATCH_BYTES))
    .action(async (opts: { timeout: string; maxOps: string; maxBytes: string }) => {
      const rootPath = resolveRepoRoot();
      const engine = openEngine(rootPath);
      const trellisDir = join(rootPath, '.trellis');
      const refused = new Set<string>();
      const transport = await IrohSyncTransport.create({
        secretKey: wireSecretKey(rootPath),
        admit: (proof, from, to) => {
          if (mayRead(trellisDir, proof, from, to)) return true;
          if (!refused.has(from) && refused.size < 100) {
            refused.add(from);
            console.log(`refused ${from}: not an approved device`);
          }
          return false;
        },
      });
      new TrellisVcsSyncPeer({
        peerId: transport.localId(),
        engine,
        transport,
        maxBatchOps: Number(opts.maxOps),
        maxBatchBytes: Number(opts.maxBytes),
        readOnly: true,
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
    .description("Connect to a peer ticket and update the read-only copy of its store")
    .requiredOption('--ticket <ticket>', 'Peer ticket (from `trellis wire ticket` / `serve`)')
    .option('--name <name>', 'What to call that machine here')
    .option('--timeout <seconds>', 'Max seconds to wait for paginated convergence', '60')
    .option('--max-ops <count>', 'Max ops per wire page', String(DEFAULT_MAX_BATCH_OPS))
    .option('--max-bytes <bytes>', 'Max byte budget per wire page', String(DEFAULT_MAX_BATCH_BYTES))
    .action(async (opts: { ticket: string; name?: string; timeout: string; maxOps: string; maxBytes: string }) => {
      const rootPath = resolveRepoRoot();
      const peerId = IrohSyncTransport.endpointIdFromTicket(opts.ticket);
      const { engine, record } = openPeerMirror(rootPath, peerId, opts.name);
      const before = engine.getOpCount();

      const transport = await IrohSyncTransport.create({
        secretKey: wireSecretKey(rootPath),
        onlyFrom: peerId,
        prove: (from, to) => wireProof(join(rootPath, '.trellis'), from, to),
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

      await transport.connectToPeer(opts.ticket, peerId, peerId);
      console.log(`endpoint ${transport.localId()}`);
      console.log(`pulling from ${peerId}`);

      let exitCode = 0;
      let notApproved = false;
      try {
        const result = await peer.pullPaginated(peerId, {
          maxOps: maxBatchOps,
          maxBytes: maxBatchBytes,
          afterHash: record.cursor,
          timeoutMs: Number(opts.timeout) * 1000,
        });
        console.log(
          `pages ${result.pull.pages} received ${result.pull.opsReceived}` +
            (result.pull.remoteTotalOps !== undefined ? `/${result.pull.remoteTotalOps}` : '') +
            (result.pull.abortedReason ? ` (aborted: ${result.pull.abortedReason})` : ''),
        );
        notApproved = result.pull.abortedReason === 'not-approved';
        // Scripts read the exit code: a pull that left ops behind did not succeed.
        if (result.pull.abortedReason || rejected > 0) exitCode = 1;
        savePeerMirror(rootPath, {
          ...record,
          pulledAt: new Date().toISOString(),
          cursor: exitCode === 0 ? result.pull.remoteHeadHash : undefined,
        });
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        exitCode = 1;
      }

      const after = engine.getOpCount();
      console.log(`applied ${applied} rejected ${rejected}`);
      for (const [reason, n] of reasons) console.log(`  ${reason} ${n}`);
      if (notApproved) {
        console.log('  that machine has not approved this device; pair it first (trellis pair)');
      }
      if (reasons.has('unknown-signer')) {
        console.log("  peer's signing key is unknown here; pair the device first (trellis pair)");
      }
      if (unattributed > 0) console.log(`unattributed ${unattributed} (unsigned)`);
      console.log(`copy of ${record.name}: ops ${before} -> ${after}`);
      await transport.close();
      process.exit(exitCode);
    });

  sync
    .command('copies [name]')
    .description("List the copies of other machines' stores, or show one copy's issues")
    .option('--json', 'Print JSON')
    .action((name: string | undefined, opts: { json?: boolean }) => {
      const rootPath = resolveRepoRoot();
      if (!name) {
        const copies = listPeerMirrors(rootPath);
        if (opts.json) return console.log(JSON.stringify(copies, null, 2));
        if (copies.length === 0) return console.log('No copies yet. Make one with trellis wire pull.');
        for (const c of copies) {
          console.log(`${c.name}  ${c.endpointId.slice(0, 8)}  pulled ${c.pulledAt ?? 'never'}`);
        }
        return;
      }
      try {
        const { engine } = openPeerMirror(rootPath, findPeerMirror(rootPath, name).endpointId);
        console.log(formatIssueList(engine.listIssues(), { json: opts.json, style: chalk }).join('\n'));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    });
}
