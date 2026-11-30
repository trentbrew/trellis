/**
 * trellis lane — Agent Lane CLI (W2)
 */

import type { Command } from 'commander';
import chalk from 'chalk';
import { existsSync } from 'fs';
import { join } from 'path';
import { TrellisVcsEngine } from '../engine.js';
import type { LaneMeta } from '../vcs/lane.js';
import * as lanePromoteMod from '../vcs/lane-promote.js';
import { gcLanes } from '../vcs/lane-gc.js';
import { commitWorktree } from '../vcs/lane-worktree.js';
import { runLaneShell } from '../vcs/lane-sandbox.js';
import { resolveRepoRoot } from './repo-path.js';
import { PROVENANCE } from '../core/persist/canonical-op.js';
import { requireDestructiveConfirm } from '../vcs/destructive-guard.js';

function formatRelativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

function formatLaneStatus(status: LaneMeta['status']): string {
  switch (status) {
    case 'active':
      return chalk.green('active');
    case 'promoting':
      return chalk.yellow('promoting');
    case 'promoted':
      return chalk.blue('promoted');
    case 'dropped':
      return chalk.dim('dropped');
    default:
      return status;
  }
}

async function openEngine(rootPath: string): Promise<TrellisVcsEngine> {
  const engine = new TrellisVcsEngine({ rootPath, provenance: PROVENANCE.cli });
  engine.open();
  await engine.syncEnvLaneFromEnv();
  return engine;
}

/**
 * Commander attaches duplicate `-p/--path` to the parent `lane` command, so
 * subcommands often see the default `"."` even when the user passed `-p`.
 * Prefer a non-default child path, else the parent's path.
 */
function resolveLaneRepoPath(
  opts: { path?: string },
  command?: { parent?: { opts: () => { path?: string } } },
): string {
  const own = opts.path;
  const parent = command?.parent?.opts()?.path;
  const pathOpt =
    own && own !== '.'
      ? own
      : parent && parent !== '.'
        ? parent
        : (own ?? parent ?? '.');
  return resolveRepoRoot(pathOpt);
}

function isStaleLane(lane: LaneMeta): boolean {
  if (lane.status !== 'active') return false;
  if (lane.leaseExpiresAt) {
    return Date.now() > new Date(lane.leaseExpiresAt).getTime();
  }
  const ageMs = Date.now() - new Date(lane.createdAt).getTime();
  return ageMs > 24 * 60 * 60 * 1000;
}

/**
 * Agent contract for `trellis lane list --json` (TRL-79): every field a lane
 * ownership view needs, with absent optional fields as `null` so the shape is
 * stable. Consumers (turtle-graphd's work source) read lanes only through this.
 */
export function laneListJson(
  engine: Pick<TrellisVcsEngine, 'getActiveLaneId' | 'getLaneOpCount'>,
  lanes: LaneMeta[],
) {
  const activeLaneId = engine.getActiveLaneId() ?? null;
  return {
    activeLaneId,
    lanes: lanes.map((l) => ({
      id: l.id,
      status: l.status,
      issueId: l.issueId ?? null,
      sessionId: l.sessionId ?? null,
      agentId: l.agentId ?? null,
      name: l.name ?? null,
      baseBranch: l.baseBranch ?? null,
      targetBranch: l.targetBranch ?? null,
      worktreePath: l.worktreePath ?? null,
      parentLaneId: l.parentLaneId ?? null,
      forkKind: l.forkKind ?? null,
      leaseExpiresAt: l.leaseExpiresAt ?? null,
      createdAt: l.createdAt,
      updatedAt: l.updatedAt ?? l.createdAt,
      opCount: engine.getLaneOpCount(l.id),
      active: activeLaneId === l.id,
    })),
  };
}

async function listLanesAction(
  opts: {
    active?: boolean;
    stale?: boolean;
    json?: boolean;
    path: string;
  },
  command?: { parent?: { opts: () => { path?: string } } },
): Promise<void> {
  const rootPath = resolveLaneRepoPath(opts, command);
  const engine = await openEngine(rootPath);

  // Commander duplicate options: `--active`/`--stale`/`--json` given to
  // `lane list` can land on the parent `lane` command instead (as `-p` does).
  const parentOpts = (command?.parent?.opts() ?? {}) as {
    active?: boolean;
    stale?: boolean;
    json?: boolean;
  };
  const active = opts.active || parentOpts.active;
  const stale = opts.stale || parentOpts.stale;
  const json = opts.json || parentOpts.json;

  let lanes = engine.listLanes();
  if (active) {
    lanes = lanes.filter((l) => l.status === 'active');
  }
  if (stale) {
    lanes = lanes.filter((l) => isStaleLane(l));
  }

  if (json) {
    console.log(JSON.stringify(laneListJson(engine, lanes), null, 2));
    return;
  }

  if (lanes.length === 0) {
    console.log(chalk.dim('No lanes'));
    return;
  }

  console.log(chalk.bold('Agent Lanes\n'));
  for (const lane of lanes) {
    const marker =
      engine.getActiveLaneId() === lane.id ? chalk.green('* ') : '  ';
    const opCount = engine.getLaneOpCount(lane.id);
    const issue = lane.issueId ? chalk.dim(` · ${lane.issueId}`) : '';
    const name = lane.name ? chalk.dim(` · ${lane.name}`) : '';
    console.log(
      `${marker}${chalk.cyan(lane.id)}  ${formatLaneStatus(lane.status)}  ${chalk.dim(`${opCount} ops`)}${name}${issue}`,
    );
    console.log(
      `    ${chalk.dim('fork')} ${lane.baseBranch} · ${formatRelativeTime(lane.createdAt)}`,
    );
    if (lane.parentLaneId) {
      console.log(
        `    ${chalk.dim('from')} ${lane.parentLaneId}${lane.forkKind ? ` (${lane.forkKind})` : ''}`,
      );
    }
    if (lane.worktreePath) {
      console.log(`    ${chalk.dim('worktree')} ${lane.worktreePath}`);
    }
  }
}

export function registerLaneCommands(program: Command): void {
  const laneCmd = program
    .command('lane')
    .description('Agent lanes — isolated op journals for multi-agent work');

  laneCmd
    .command('fork <parentId>')
    .description('Fork a sibling lane from an existing lane (ADR 0006)')
    .option('--session <id>', 'New session id for the fork')
    .option('--issue <id>', 'Issue id override (default: inherit from parent)')
    .option('--child', 'Child fork from parent lane head (ADR 0007)')
    .option('--worktree <path>', 'Optional git worktree path (W5)')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(async (parentId, opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const engine = await openEngine(rootPath);

      try {
        const meta = await engine.forkLane(parentId, {
          sessionId: opts.session,
          issueId: opts.issue,
          worktreePath: opts.worktree,
          forkKind: opts.child ? 'child' : 'sibling',
        });

        console.log(chalk.green(`✓ Lane forked: ${chalk.bold(meta.id)}`));
        console.log(`  ${chalk.dim('Parent:')}   ${parentId}`);
        console.log(`  ${chalk.dim('Base:')}     ${meta.baseBranch} @ ${meta.baseOpHash.slice(0, 20)}…`);
        if (meta.issueId) {
          console.log(`  ${chalk.dim('Issue:')}    ${meta.issueId}`);
        }
        if (meta.sessionId) {
          console.log(`  ${chalk.dim('Session:')}  ${meta.sessionId}`);
        }
        if (meta.forkKind) {
          console.log(`  ${chalk.dim('Fork kind:')}  ${meta.forkKind}`);
        }
        if (meta.virtualBaseOpHash) {
          console.log(
            `  ${chalk.dim('Virtual base:')} ${meta.virtualBaseOpHash.slice(0, 20)}…`,
          );
        }
        console.log(
          chalk.dim(`  Enter: trellis lane enter ${meta.id}  |  export TRELLIS_LANE_ID=${meta.id}`),
        );
      } catch (err: unknown) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });

  laneCmd
    .command('split')
    .description(
      'Open a fresh domain lane and enter it (leave current lane if any; no issue required)',
    )
    .option('--name <slug>', 'Domain label for the new lane (e.g. tql-docs)')
    .option('--from <branch>', 'Base branch (default: integration branch)')
    .option('--session <id>', 'Bind to agent session')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(async (opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const engine = await openEngine(rootPath);

      try {
        const { meta, splitFrom } = await engine.splitLane({
          name: opts.name,
          fromBranch: opts.from,
          sessionId: opts.session,
        });

        console.log(chalk.green(`✓ Split into lane ${chalk.bold(meta.id)}`));
        if (meta.name) {
          console.log(`  ${chalk.dim('Name:')}     ${meta.name}`);
        }
        if (splitFrom) {
          console.log(`  ${chalk.dim('From:')}     ${splitFrom}`);
        }
        console.log(`  ${chalk.dim('Base:')}     ${meta.baseBranch} @ ${meta.baseOpHash.slice(0, 20)}…`);
        if (meta.worktreePath) {
          console.log(`  ${chalk.dim('Worktree:')} ${meta.worktreePath}`);
        }
        console.log(
          chalk.dim(`  export TRELLIS_LANE_ID=${meta.id}`),
        );
        console.log(
          chalk.dim(
            '  Convention: when the topic jumps, split — do not continue in a catch-all lane.',
          ),
        );
      } catch (err: unknown) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });

  laneCmd
    .command('create')
    .description('Create a lane forked from the integration branch head')
    .option('--from <branch>', 'Base branch (default: integration branch)')
    .option('--to <branch>', 'Promotion target branch')
    .option('--issue <id>', 'Link to issue id')
    .option('--session <id>', 'Bind to agent session (Cursor conversation id)')
    .option('--agent <agentId>', 'Agent attribution override')
    .option('--worktree <path>', 'Optional git worktree path (W5)')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(async (opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const engine = await openEngine(rootPath);

      try {
        const meta = await engine.createLane({
          fromBranch: opts.from,
          targetBranch: opts.to,
          issueId: opts.issue,
          sessionId: opts.session,
          worktreePath: opts.worktree,
        });

        console.log(chalk.green(`✓ Lane created: ${chalk.bold(meta.id)}`));
        console.log(`  ${chalk.dim('Base:')}     ${meta.baseBranch} @ ${meta.baseOpHash.slice(0, 20)}…`);
        console.log(`  ${chalk.dim('Target:')}   ${meta.targetBranch}`);
        if (meta.worktreePath) {
          console.log(`  ${chalk.dim('Worktree:')} ${meta.worktreePath}`);
        }
        if (meta.issueId) {
          console.log(`  ${chalk.dim('Issue:')}    ${meta.issueId}`);
        }
        if (meta.sessionId) {
          console.log(`  ${chalk.dim('Session:')}  ${meta.sessionId}`);
        }
        console.log(
          chalk.dim(`  Enter: trellis lane enter ${meta.id}  |  export TRELLIS_LANE_ID=${meta.id}`),
        );
        if (!meta.worktreePath) {
          console.log(
            chalk.yellow(
              '  No worktree — set lanes.worktreeBind in .trellis/config.json and use a CLI build that includes TRL-40 (bun src/cli/index.ts or rebuild dist).',
            ),
          );
        }
      } catch (err: unknown) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });

  laneCmd
    .command('ensure')
    .description('Find or create a session-scoped lane (Cursor tab isolation)')
    .requiredOption('--session <id>', 'Session / conversation id')
    .option('--issue <id>', 'Link to issue id')
    .option('--enter', 'Enter the lane after ensure')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(async (opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const engine = await openEngine(rootPath);

      try {
        const meta = await engine.ensureSessionLane({
          sessionId: opts.session,
          issueId: opts.issue,
          enter: opts.enter,
        });

        console.log(chalk.green(`✓ Session lane: ${chalk.bold(meta.id)}`));
        if (meta.worktreePath) {
          console.log(`  ${chalk.dim('Worktree:')} ${meta.worktreePath}`);
        }
        console.log(
          chalk.dim(`  export TRELLIS_LANE_ID=${meta.id}`),
        );
      } catch (err: unknown) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });

  laneCmd
    .command('worktree <id>')
    .description('Provision or repair the git worktree for a lane (idempotent)')
    .option('--worktree <path>', 'Explicit worktree path (W5)')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(async (id, opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const engine = await openEngine(rootPath);

      try {
        const meta = await engine.ensureLaneWorktree(id, opts.worktree);
        console.log(chalk.green(`✓ Lane worktree ready: ${chalk.bold(meta.id)}`));
        console.log(`  ${chalk.dim('Worktree:')} ${meta.worktreePath}`);
      } catch (err: unknown) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });

  laneCmd
    .description('List agent lanes')
    .option('--active', 'Show only active lanes')
    .option('--stale', 'Show only stale active lanes (lease expired or >24h)')
    .option('--json', 'Emit machine-readable JSON (no color)')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(listLanesAction);

  laneCmd
    .command('list')
    .description('List agent lanes')
    .option('--active', 'Show only active lanes')
    .option('--stale', 'Show only stale active lanes (lease expired or >24h)')
    .option('--json', 'Emit machine-readable JSON (no color)')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(listLanesAction);

  laneCmd
    .command('enter <id>')
    .description('Enter a lane (route writes to lane journal)')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(async (id, opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const engine = await openEngine(rootPath);

      try {
        await engine.enterLane(id);
        console.log(chalk.green(`✓ Entered lane ${chalk.bold(id)}`));
        console.log(
          chalk.dim(`  export TRELLIS_LANE_ID=${id}  for subprocess agents`),
        );
      } catch (err: unknown) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });

  laneCmd
    .command('shell [id]')
    .description(
      'Enter a lane inside an isolated sandbox (reflink clone + bwrap; no network by default)',
    )
    .option('--net', 'Allow network access inside the sandbox')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(async (id, opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const engine = await openEngine(rootPath);

      const laneId = id ?? engine.getActiveLaneId();
      if (!laneId) {
        console.error(
          chalk.red(
            'No lane id given and no active lane — pass an id, or `trellis lane enter <id>` first',
          ),
        );
        process.exit(1);
      }

      try {
        const meta = await engine.ensureLaneWorktree(laneId);
        if (!meta.worktreePath) {
          console.error(
            chalk.red(
              'Lane has no worktree — enable lanes.worktreeBind in .trellis/config.json',
            ),
          );
          process.exit(1);
        }

        console.log(
          chalk.dim(
            `→ ${meta.worktreePath} ${opts.net ? '(network on)' : '(no network)'}`,
          ),
        );
        const code = runLaneShell({
          worktreePath: meta.worktreePath,
          laneId: meta.id,
          net: opts.net,
        });

        const commit = commitWorktree(
          meta.worktreePath,
          `trellis: lane shell session @ ${meta.id}`,
        );
        if (commit.committed) {
          console.log(chalk.dim(`  committed ${commit.commitHash?.slice(0, 12)}`));
        }

        process.exit(code);
      } catch (err: unknown) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });

  laneCmd
    .command('leave')
    .description('Leave the active lane')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(async (opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const engine = await openEngine(rootPath);

      const active = engine.getActiveLaneId();
      if (!active) {
        console.log(chalk.dim('No active lane'));
        return;
      }

      await engine.leaveLane();
      console.log(chalk.green(`✓ Left lane ${chalk.bold(active)}`));
    });

  laneCmd
    .command('status')
    .description('Show active lane or a specific lane')
    .argument('[id]', 'Lane id (default: active session)')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(async (id, opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const engine = await openEngine(rootPath);

      const laneId = id ?? engine.getActiveLaneId();
      if (!laneId) {
        console.log(chalk.dim('No active lane'));
        return;
      }

      const summary = engine.summarizeLane(laneId);
      const { meta, ops, filePaths, integrationHead, coherence } = summary;
      const active = engine.getActiveLaneId() === laneId;

      console.log(chalk.bold(`Lane ${meta.id}${active ? chalk.green(' (active)') : ''}\n`));
      console.log(`  ${chalk.dim('Status:')}      ${formatLaneStatus(meta.status)}`);
      if (meta.name) {
        console.log(`  ${chalk.dim('Name:')}        ${meta.name}`);
      }
      console.log(`  ${chalk.dim('Base:')}        ${meta.baseBranch} @ ${meta.baseOpHash}`);
      console.log(`  ${chalk.dim('Target:')}      ${meta.targetBranch}`);
      console.log(`  ${chalk.dim('Head:')}        ${meta.headOpHash ?? '—'}`);
      console.log(`  ${chalk.dim('Ops:')}         ${ops.length} in lane journal`);
      console.log(
        `  ${chalk.dim('Integration:')} ${integrationHead ?? '—'} (${meta.targetBranch} head)`,
      );
      if (meta.issueId) {
        console.log(`  ${chalk.dim('Issue:')}       ${meta.issueId}`);
      }
      if (meta.parentLaneId) {
        console.log(`  ${chalk.dim('Parent:')}      ${meta.parentLaneId}`);
      }
      if (meta.forkKind) {
        console.log(`  ${chalk.dim('Fork kind:')}  ${meta.forkKind}`);
      }
      if (meta.virtualBaseOpHash) {
        console.log(
          `  ${chalk.dim('Virtual base:')} ${meta.virtualBaseOpHash.slice(0, 20)}…`,
        );
      }
      if (meta.sessionId) {
        console.log(`  ${chalk.dim('Session:')}     ${meta.sessionId}`);
      }
      if (meta.agentId) {
        console.log(`  ${chalk.dim('Agent:')}       ${meta.agentId}`);
      }
      if (meta.worktreePath) {
        console.log(`  ${chalk.dim('Worktree:')}   ${meta.worktreePath}`);
      }
      if (filePaths.length > 0) {
        console.log(`  ${chalk.dim('Files:')}       ${filePaths.length} touched`);
      }

      const domainLabels =
        coherence.domains.length > 0
          ? coherence.domains.map((d) => d.label).join(', ')
          : '—';
      console.log(
        `  ${chalk.dim('Domains:')}     ${coherence.domainCount} (${domainLabels})`,
      );
      console.log(
        `  ${chalk.dim('Repos:')}       ${coherence.repoCount} (${coherence.repos.join(', ') || '—'})`,
      );
      if (coherence.suggestSplit) {
        console.log(
          `  ${chalk.yellow('Coherence:')}   spread > 1 — ${coherence.reason ?? 'split recommended'}`,
        );
        console.log(
          `  ${chalk.dim('Next:')}        trellis lane split --name <domain>`,
        );
      }

      if (active) {
        const mat = engine.getMaterializationStats();
        const cacheLabel = mat.integrationCacheHit
          ? chalk.green('hit')
          : chalk.yellow('miss');
        console.log(
          `  ${chalk.dim('Materialize:')} integration replay ${mat.integrationOpsReplayed} ops (${cacheLabel}), lane overlay ${mat.laneOpsReplayed} ops`,
        );
      }
    });

  laneCmd
    .command('diff <id>')
    .description('Summarize lane journal vs integration head')
    .option('--to <branch>', 'Integration branch (default: lane target)')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(async (id, opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const engine = await openEngine(rootPath);

      try {
        const { meta, ops, filePaths, integrationHead } = engine.summarizeLane(id);
        const target = opts.to ?? meta.targetBranch;

        console.log(chalk.bold(`Lane diff: ${id}\n`));
        console.log(`  ${chalk.dim('Fork base:')}     ${meta.baseOpHash}`);
        console.log(
          `  ${chalk.dim('Integration head:')} ${integrationHead ?? '—'} (${target})`,
        );
        console.log(`  ${chalk.dim('Lane ops:')}        ${ops.length}`);
        console.log(`  ${chalk.dim('Kinds:')}          ${summarizeOpKinds(ops)}`);

        if (filePaths.length > 0) {
          console.log(`\n  ${chalk.bold('Touched files')}`);
          for (const path of filePaths.slice(0, 20)) {
            console.log(`    ${path}`);
          }
          if (filePaths.length > 20) {
            console.log(chalk.dim(`    … and ${filePaths.length - 20} more`));
          }
        }

        console.log(
          chalk.dim(`\n  Promote: trellis lane promote ${id}`),
        );
      } catch (err: unknown) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });

  laneCmd
    .command('promote <id>')
    .description(
      'Promote lane ops onto integration and create a milestone (promote == milestone)',
    )
    .option('-m, --message <message>', 'Milestone narrative (auto-drafted if omitted)')
    .option('--no-milestone', 'Promote without creating a milestone')
    .option('--to <branch>', 'Target branch (default: lane target)')
    .option('--dry-run', 'Run conflict detection only; no writes')
    .option('--explain', 'Human-readable conflict report')
    .option('--require-test', 'Run promote.require suites before promoting')
    .option('--force-lock', 'Clear promote lock and proceed (use when lock is stale)')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(async (id, opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const engine = await openEngine(rootPath);

      try {
        const result = await engine.promoteLane(id, {
          dryRun: opts.dryRun,
          explain: opts.explain,
          toBranch: opts.to,
          requireTest: opts.requireTest,
          forceLock: opts.forceLock,
          message: opts.message,
          milestone: opts.milestone !== false,
        });

        if (opts.explain || opts.dryRun || !result.canPromote) {
          console.log(lanePromoteMod.formatPromoteExplain(result));
        }

        if (result.promoted) {
          console.log(
            chalk.green(
              `✓ Promoted ${chalk.bold(id)} — ${result.integrationOpsAppended ?? 0} integration ops`,
            ),
          );
          if (result.milestoneMessage) {
            console.log(
              `  ${chalk.dim('Milestone:')} ${result.milestoneMessage}${result.milestoneId ? chalk.dim(` (${result.milestoneId})`) : ''}`,
            );
          }
          if (result.gitSync?.committed) {
            console.log(
              `  ${chalk.dim('Git:')}      committed ${result.gitSync.commitHash?.slice(0, 12) ?? ''}`,
            );
          } else if (result.gitSync?.skipped) {
            console.log(
              chalk.yellow(`  Git:      not committed: ${result.gitSync.skipped}`),
            );
          } else if (result.gitSync && !result.gitSync.committed) {
            console.log(chalk.dim('  Git:      working tree already matches integration'));
          }
        } else if (!opts.dryRun && !result.canPromote) {
          process.exit(1);
        } else if (opts.dryRun && !result.canPromote) {
          console.log(chalk.dim('\n  Nothing to promote — add lane ops first'));
        } else if (opts.dryRun && result.canPromote) {
          console.log(chalk.dim('\n  Run without --dry-run to apply'));
        }
      } catch (err: unknown) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });

  laneCmd
    .command('gc')
    .description(
      'Sweep lane lifecycle — classify by bound issue; dry-run default',
    )
    .option('--apply', 'Execute dispositions (promote/drop/garden)')
    .option(
      '--force',
      'Allow destructive drop of lanes that carry ops',
    )
    .option('--session <id>', 'Restrict sweep to one session (session-end hook)')
    .option(
      '--session-end',
      'Session-end semantics: treat the session lanes as stale now and never auto-promote (intended with --session)',
    )
    .option('-p, --path <path>', 'Repository path', '.')
    .action(async (opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const engine = await openEngine(rootPath);

      try {
        const rows = await gcLanes(engine, {
          apply: opts.apply,
          force: opts.force,
          sessionId: opts.session,
          sessionEnd: opts.sessionEnd,
        });

        const color: Record<string, (s: string) => string> = {
          promote: chalk.green,
          drop: chalk.red,
          garden: chalk.yellow,
          leave: chalk.dim,
        };

        console.log(chalk.bold('Lane GC — disposition sweep\n'));
        console.log(
          `${chalk.dim('lane'.padEnd(44))} ${chalk.dim('issue'.padEnd(12))} ${chalk.dim('ops'.padEnd(4))} ${chalk.dim('disposition'.padEnd(12))} action`,
        );

        const counts: Record<string, number> = {};
        for (const row of rows) {
          const label = opts.apply ? row.action : `would ${row.disposition}`;
          const shortId = row.laneId.slice(0, 13);
          console.log(
            `${color[row.disposition](shortId.padEnd(44))} ${(row.boundIssue ?? '—').padEnd(12)} ${String(row.opCount).padEnd(4)} ${color[row.disposition](row.disposition.padEnd(12))} ${chalk.dim(label)}`,
          );
          console.log(`    ${chalk.dim(row.reason)}`);
          counts[row.disposition] = (counts[row.disposition] ?? 0) + 1;
        }

        console.log('');
        for (const [k, n] of Object.entries(counts)) {
          console.log(`  ${color[k](`${k}: ${n}`)}`);
        }
        console.log(
          opts.apply
            ? chalk.dim(`\n  ${rows.filter((r) => r.action !== 'none').length} action(s) executed`)
            : chalk.dim('\n  Dry run — pass --apply to execute'),
        );
      } catch (err: unknown) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });

  laneCmd
    .command('watch')
    .description('Live lane dashboard in the browser (SSE)')
    .option('-p, --path <path>', 'Repository path', '.')
    .option('--port <port>', 'HTTP port', '3939')
    .option('--poll <ms>', 'Snapshot poll interval (ms)', '1000')
    .option(
      '--strict-port',
      'Exit if --port is in use (default: try the next free port)',
    )
    .option('--no-open', 'Do not auto-open browser')
    .option('--dev', 'UI dev mode: esbuild watch + SSE live reload (or TRELLIS_UI_DEV=1)')
    .option('--host <addr>', 'Bind address (default 127.0.0.1; ADR 0053)')
    .option(
      '--allow-origin <origin>',
      'Extra browser origin allowed CORS + writes (repeatable)',
      (value: string, previous: string[]) => [...previous, value],
      [] as string[],
    )
    .action(async (opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const port = parseInt(opts.port, 10) || 3939;
      const pollMs = parseInt(opts.poll, 10) || 1000;

      const { startLanesDashboard } = await import('../ui/lanes-dashboard.js');

      try {
        const handle = await startLanesDashboard({
          rootPath,
          port,
          pollMs,
          dev: !!opts.dev,
          host: opts.host,
          allowOrigins: opts.allowOrigin,
          rotatePort: !opts.strictPort,
        });
        const { warnIfExposed, urlHost } = await import('./admin.js');
        const url = `http://${urlHost(handle.host)}:${handle.port}/`;
        warnIfExposed(handle.host);

        if (handle.port !== port) {
          console.log(
            chalk.yellow(`  Port ${port} in use → listening on ${handle.port}`),
          );
        }
        console.log(chalk.green(`✓ Lane dashboard → ${chalk.bold(url)}`));
        if (opts.dev) {
          console.log(chalk.dim('  UI dev: esbuild watch → .trellis/ui-dev/ · SSE /__dev/reload'));
        }
        console.log(chalk.dim('  SSE stream: /api/lanes/stream'));
        console.log(chalk.dim('  Press Ctrl+C to stop\n'));

        if (opts.open !== false) {
          const { openBrowser } = await import('./open-browser.js');
          openBrowser(url);
        }

        process.on('SIGINT', () => {
          handle.stop();
          console.log(chalk.dim('\nDashboard stopped.'));
          process.exit(0);
        });
      } catch (err: unknown) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });

  laneCmd
    .command('lock-status')
    .description('Show promote lock status for this repo')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(async (opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const trellisDir = join(rootPath, '.trellis');
      if (!existsSync(trellisDir)) {
        console.log(chalk.dim('Not a Trellis workspace'));
        process.exit(1);
      }
      const { getPromoteLockStatus } = await import('../vcs/promote-lock.js');
      const status = getPromoteLockStatus(trellisDir);
      if (!status.record) {
        console.log(chalk.dim('No promote lock'));
        return;
      }
      const rec = status.record;
      if (status.locked) {
        console.log(
          chalk.yellow(
            `Locked: lane ${rec.laneId} · pid ${rec.pid} · since ${rec.acquiredAt}`,
          ),
        );
      } else if (status.stale) {
        console.log(
          chalk.dim(
            `Stale lock: lane ${rec.laneId} · pid ${rec.pid} · since ${rec.acquiredAt}`,
          ),
        );
        console.log(chalk.dim('  Use trellis lane promote <id> --force-lock to clear'));
      }
    });

  laneCmd
    .command('drop <id>')
    .description('Drop a lane (archive journal on disk)')
    .option('-p, --path <path>', 'Repository path', '.')
    .option(
      '--confirm-destructive',
      'Allow lane drop (or set TRELLIS_CONFIRM_DESTRUCTIVE=1)',
    )
    .action(async (id, opts, command) => {
      const rootPath = resolveLaneRepoPath(opts, command);
      const engine = await openEngine(rootPath);

      try {
        requireDestructiveConfirm({
          action: 'lane-drop',
          confirmDestructive: opts.confirmDestructive,
        });
        await engine.dropLane(id);
        console.log(chalk.green(`✓ Dropped lane ${chalk.bold(id)}`));
      } catch (err: unknown) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
    });
}

function summarizeOpKinds(ops: { kind: string }[]): string {
  const counts = new Map<string, number>();
  for (const op of ops) {
    counts.set(op.kind, (counts.get(op.kind) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([kind, n]) => `${kind.replace('vcs:', '')}:${n}`)
    .join(', ');
}
