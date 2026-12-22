#!/usr/bin/env bun

/**
 * TrellisVCS CLI
 *
 * Commands:
 *   init     Initialize a new TrellisVCS repository
 *   status   Show current repository status
 *   log      Show operation history
 *   watch    Start file watcher (foreground)
 *   lane     Agent lanes — isolated op journals
 *   files    List tracked files
 *   import   Import from a Git repository
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { resolve, join, dirname, relative } from 'path';
import { tryAcquireCatchUpLock } from '../vcs/catchup-lock.js';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import {
  scaffoldIssueDoc,
  issueDocExists,
} from '../vcs/issue-doc.js';
// @inquirer/prompts is lazy-imported only in init command (saves ~116ms on every other command)
import { TrellisVcsEngine } from '../engine.js';
import { issueEntityId } from '../vcs/types.js';
import { PROVENANCE } from '../core/persist/canonical-op.js';
import { summarizeDecisions, parseTimeArg, type StatsGroup } from '../decisions/stats.js';
import { TrellisKernel } from '../core/kernel/trellis-kernel.js';
import { SqliteKernelBackend } from '../core/persist/sqlite-backend.js';
import { QueryEngine, parseQuery, parseSimple } from '../core/query/index.js';
import {
  OntologyRegistry,
  validateStore,
  builtinOntologies,
} from '../core/ontology/index.js';
import { buildRAGContext } from '../embeddings/auto-embed.js';
import {
  formatCriterionStatus as fmtCriterionStatus,
  formatEntity,
  formatEntityList,
  formatFactList,
  formatIssue,
  formatIssueList,
  formatLinkList,
  formatPriority as fmtPriority,
  formatQueryResult,
} from '../format/index.js';
import type { IdentityConfig } from '../identity/identity.js';
import { VectorStore } from '../embeddings/store.js';
import { embed } from '../embeddings/model.js';
import { EmbeddingManager } from '../embeddings/search.js';
import { importFromGit } from '../git/git-importer.js';
import { importGitBug } from '../git/git-bug-importer.js';
import { importGitHub } from '../git/github-importer.js';
import { exportToGit } from '../git/git-exporter.js';
import { buildRepoExamples } from './examples.js';
import {
  validateIssueCreateTitle,
  parseAcceptanceCriteriaArgs,
  type AcceptanceCriterionArg,
} from './issue-create-guard.js';
import {
  createIdentity,
  saveIdentity,
  loadIdentity,
  hasIdentity,
  toPublicIdentity,
  savePersonIdentity,
  loadPersonIdentity,
  hasPersonIdentity,
  pairStart,
  pairJoin,
  pairApprove,
  pairAccept,
  listDevices,
  revokeDevice,
  provisionDevice,
  assertDeviceKind,
  writeSecretFile,
  deviceFingerprint,
  decodePayload,
  renderPairingQr,
  JOIN_PREFIX,
} from '../identity/index.js';
import {
  loadLexicons,
  lexiconSearchDirs,
  vocabulary,
  vocabularyTargets,
} from '../lexicon/vocabulary.js';
import {
  loadProfile,
  saveProfile,
  hasProfile,
  updateProfile,
  inferProjectContext,
  writeAgentScaffold,
  writeIdeScaffold,
  seedContext,
} from '../scaffold/index.js';
import { onboardFirstRun } from './onboarding.js';
import { cliVersion, findRepoRoot, resolveRepoRoot } from './repo-path.js';
import { createOntologyRegistry } from './load-repo-ontologies.js';
import { handleCliError } from './errors.js';
import { applyInitIndexGate, isHomePath } from '../vcs/init-storage-guard.js';
import {
  clearHeartbeat,
  readPresence,
  resolveSessionId,
  writeHeartbeat,
  type PresenceInfo,
} from '../presence/ledger.js';
import { readCensus, censusWorkLabel, type CensusAgent } from '../presence/census.js';
import {
  filterByQuota,
  summarizeQuota,
  type QuotaView,
} from '../presence/quota.js';
import { buildWip, noteEntityAttrs, cycleAttrs } from '../operator/wip.js';
import { readDecisions, decisionDependents } from '../operator/decisions.js';
import { entityConflicts } from '../vcs/causal-fold.js';
import { buildCadence, type CadenceSignal } from '../operator/cadence.js';
import { requireDestructiveConfirm } from '../vcs/destructive-guard.js';
import { registerLaneCommands } from './lane.js';
import { registerGuardCommand } from './guard.js';
import { registerAdminCommands } from './admin.js';
import { registerTestCommands } from './test-cli.js';
import { registerBrowserCommands } from './browser-cli.js';
import { registerProtocolCommands } from './protocol.js';
import { registerContextCommands } from './context.js';
import { registerDoctorCommand } from './doctor.js';
import { registerQueryStressCommand } from './query-stress.js';
import { registerStorageCommand } from './storage.js';
import { registerRemoteCommands } from './remote-cli.js';
import { registerCloneCommands } from './clone-cli.js';
import { registerLedgerSpriteCommands } from './ledger-sprite-cli.js';
import { registerSyncCommands } from './sync-cli.js';
import { registerPeerSyncCommands } from './peer-sync-cli.js';
import { registerRegistryCommands } from './registry-cli.js';
import { registerPublishCommands } from './publish-cli.js';
import { registerOpsCommands } from './ops-cli.js';
import { parseRule } from '../core/query/parser.js';
import { loadStoreRules, RULE_TYPE, validateRules } from '../core/query/rules.js';
import type { DatalogRule } from '../core/query/types.js';
import type { Atom, EAVStore } from '../core/store/eav-store.js';
import { registerWorkflowCommands } from './workflow-cli.js';
import { registerPipelineCommands } from './pipeline-cli.js';
import { registerAgentCommands } from './agent-cli.js';
import { registerProfileCommands } from './profile-cli.js';
import { registerEvalCommands } from './eval-cli.js';
import { registerPlanCommands } from './plan-cli.js';
import { registerSandboxCommands } from './sandbox-cli.js';

export type IdeType =
  | 'cursor'
  | 'devin'
  | 'claude'
  | 'copilot'
  | 'codex'
  | 'gemini'
  | 'none';
export type WorkspaceFootprint = 'minimal' | 'standard' | 'full';
export type FrameworkType =
  | 'react'
  | 'vue'
  | 'svelte'
  | 'next'
  | 'nuxt'
  | 'remotion'
  | 'expo'
  | 'bun'
  | 'node'
  | 'cli'
  | 'library'
  | 'animation'
  | 'games'
  | 'none';

const program = new Command();

program
  .name('trellis')
  .description('TrellisVCS — graph-native, code-first version control')
  .version(cliVersion(), '-v, --version');

async function runInit(
  rootPath: string,
  opts: {
    interactive?: boolean;
    ides?: string[];
    framework?: string;
    footprint?: string;
    plugins?: string[];
    indexWorkspace?: boolean;
    explicitIndexWorkspace?: boolean;
    identity?: 'new' | 'existing' | 'skip';
    forceHome?: boolean;
  } = {},
): Promise<{
  selectedIdes: string[];
  footprint: string;
  framework: string;
  opsCreated: number;
  filesIndexed: number;
  indexWorkspace: boolean;
}> {
  if (isHomePath(rootPath) && !opts.forceHome) {
    throw new Error(
      'Refusing to initialize a Trellis repository at $HOME (pass --force-home to override)',
    );
  }

  const isInteractive =
    opts.interactive !== false &&
    process.stdout.isTTY &&
    !process.argv.includes('--no-interactive');

  if (TrellisVcsEngine.isRepo(rootPath)) {
    return {
      selectedIdes: opts.ides || [],
      footprint: opts.footprint || 'standard',
      framework: opts.framework || 'none',
      opsCreated: 0,
      filesIndexed: 0,
      indexWorkspace: opts.indexWorkspace ?? false,
    };
  }

  if (!hasProfile()) {
    await onboardFirstRun({
      interactive: isInteractive,
      identityFlag: opts.identity,
    });
  }

  const preInfer = await inferProjectContext(rootPath);
  const detectedFramework = preInfer.framework;

  let selectedIdes: string[] = opts.ides || [];
  let footprint: WorkspaceFootprint =
    (opts.footprint as WorkspaceFootprint) || 'standard';
  let framework: FrameworkType =
    (opts.framework as FrameworkType) || detectedFramework || 'none';
  let plugins: string[] = opts.plugins || [];
  let indexWorkspace = opts.indexWorkspace ?? false;

  if (!isInteractive && framework === 'none' && detectedFramework) {
    framework = detectedFramework;
  }

  if (!isInteractive && selectedIdes.length === 0) {
    selectedIdes = ['cursor'];
  }

  if (isInteractive) {
    const { select, checkbox } = await import('@inquirer/prompts');
    console.log(chalk.cyan('\n  Configuring workspace...'));

    const setupType = await select({
      message: 'Choose your setup mode:',
      choices: [
        {
          name: '⚡ Minimal Setup (One-shot setup with detected defaults)',
          value: 'minimal',
        },
        {
          name: '🔧 Custom Guided Setup (Customize framework, IDEs, footprint, features)',
          value: 'custom',
        },
      ],
      default: 'minimal',
    });

    if (setupType === 'minimal') {
      footprint = 'minimal';
      framework = detectedFramework || 'none';
      indexWorkspace = false;

      // Auto-detect active/relevant IDEs
      const ides: string[] = [];
      const envKeys = Object.keys(process.env).join(',').toLowerCase();
      if (process.env.TERM_PROGRAM === 'Devin' || envKeys.includes('devin')) {
        ides.push('devin');
      } else if (
        process.env.TERM_PROGRAM === 'vscode' ||
        envKeys.includes('cursor')
      ) {
        ides.push('cursor');
      } else {
        // Default to both Cursor and Devin to cover bases
        ides.push('cursor', 'devin');
      }
      selectedIdes = ides;
      plugins = [];

      console.log(
        chalk.green(`  ✓ Detected project type: ${chalk.bold(framework)}`),
      );
      console.log(
        chalk.green(
          `  ✓ Scaffolding rules for: ${chalk.bold(selectedIdes.join(', '))}`,
        ),
      );
    } else {
      const frameworkChoices = [
        { name: 'React', value: 'react' },
        { name: 'Vue', value: 'vue' },
        { name: 'Svelte', value: 'svelte' },
        { name: 'Next.js', value: 'next' },
        { name: 'Nuxt', value: 'nuxt' },
        { name: 'Remotion', value: 'remotion' },
        { name: 'Expo / React Native', value: 'expo' },
        { name: 'Bun runtime', value: 'bun' },
        { name: 'Node.js server', value: 'node' },
        { name: 'CLI tool', value: 'cli' },
        { name: 'Library / Package', value: 'library' },
        { name: 'Animation studio', value: 'animation' },
        { name: 'Games', value: 'games' },
        { name: 'None / Vanilla', value: 'none' },
      ];

      framework = (await select({
        message: detectedFramework
          ? `What type of project are you building? (detected: ${detectedFramework})`
          : 'What type of project are you building?',
        choices: frameworkChoices,
        default: (opts.framework ||
          detectedFramework ||
          'none') as FrameworkType,
      })) as FrameworkType;

      const ideChoices = [
        {
          name: 'Cursor',
          value: 'cursor',
          checked: selectedIdes.includes('cursor') || selectedIdes.length === 0,
        },
        {
          name: 'Devin',
          value: 'devin',
          checked: selectedIdes.includes('devin'),
        },
        {
          name: 'Claude Desktop',
          value: 'claude',
          checked: selectedIdes.includes('claude'),
        },
        {
          name: 'VS Code Copilot',
          value: 'copilot',
          checked: selectedIdes.includes('copilot'),
        },
        {
          name: 'Google Gemini (Code Assist)',
          value: 'gemini',
          checked: selectedIdes.includes('gemini'),
        },
        {
          name: 'OpenAI Codex',
          value: 'codex',
          checked: selectedIdes.includes('codex'),
        },
      ];

      selectedIdes = await checkbox({
        message: 'Which IDEs/agents do you want to scaffold for?',
        choices: ideChoices,
      });

      footprint = await select({
        message: 'How minimal do you want your workspace?',
        choices: [
          { name: 'Minimal (just agent rules)', value: 'minimal' },
          { name: 'Standard (includes skills + workflows)', value: 'standard' },
          { name: 'Full (kitchen sink)', value: 'full' },
        ],
        default: footprint,
      });

      plugins = await checkbox({
        message: 'Select features:',
        choices: [
          {
            name: 'Sub-projects (monorepo, workspaces)',
            value: 'sub-projects',
            checked: plugins.includes('sub-projects'),
          },
          { name: 'P2P Sync', value: 'p2p', checked: plugins.includes('p2p') },
          {
            name: 'MCP Server',
            value: 'mcp',
            checked: plugins.includes('mcp'),
          },
          {
            name: 'UI Components',
            value: 'ui-components',
            checked: plugins.includes('ui-components'),
          },
          {
            name: 'Media Pipelines',
            value: 'media-pipelines',
            checked: plugins.includes('media-pipelines'),
          },
          {
            name: 'Brand System',
            value: 'brand-system',
            checked: plugins.includes('brand-system'),
          },
          {
            name: 'Agent Memory',
            value: 'agent-memory',
            checked: plugins.includes('agent-memory'),
          },
          {
            name: 'Workflows',
            value: 'workflows',
            checked: plugins.includes('workflows') || footprint !== 'minimal',
          },
        ],
      });

      if (plugins.includes('sub-projects') && !plugins.includes('workflows')) {
        plugins.push('workflows');
      }
    }
  }

  const gate = await applyInitIndexGate({
    rootPath,
    indexWorkspace,
    explicitIndexWorkspace: opts.explicitIndexWorkspace,
    isInteractive,
    confirmLargeIndex: isInteractive
      ? async () => {
        const { confirm } = await import('@inquirer/prompts');
        return confirm({
          message:
            'This workspace exceeds the safe indexing threshold. Index all files anyway?',
          default: false,
        });
      }
      : undefined,
  });

  if (!gate.ok) {
    throw new Error(gate.message);
  }

  indexWorkspace = gate.indexWorkspace;
  if (gate.umbrellaWarning) {
    console.log(chalk.yellow(`  ⚠ ${gate.umbrellaWarning}`));
  }

  const engine = new TrellisVcsEngine({
    rootPath,
    indexWorkspace,
    provenance: PROVENANCE.cli,
  });
  let renderedProgress = false;
  const result = await engine.initRepo({
    indexWorkspace,
    onProgress: (progress) => {
      renderedProgress = true;
      if (progress.phase === 'done') {
        process.stdout.write('\r\x1b[2K');
        return;
      }

      const label =
        progress.phase === 'discovering'
          ? 'Discovering…'
          : progress.phase === 'hashing'
            ? 'Hashing…'
            : progress.phase === 'scaffolding'
              ? 'Scaffolding…'
              : 'Scanning…';

      process.stdout.write(
        `\r\x1b[2K  ${chalk.dim(label)} ${progress.message}`,
      );
    },
  });

  if (renderedProgress) {
    process.stdout.write('\n');
  }

  if (selectedIdes && selectedIdes.length > 0) {
    for (const selectedIde of selectedIdes) {
      writeIdeScaffold(rootPath, {
        ide: selectedIde as IdeType,
        footprint,
        framework,
        plugins,
        rootPath,
        context: result.context,
        profile: loadProfile(),
      });
    }
  }

  return {
    selectedIdes,
    footprint,
    framework,
    opsCreated: result.opsCreated,
    filesIndexed: result.filesIndexed,
    indexWorkspace: result.indexWorkspace,
  };
}

// ---------------------------------------------------------------------------
// trellis init
// ---------------------------------------------------------------------------

program
  .command('init')
  .description(
    'Initialize a new TrellisVCS repository in the current directory',
  )
  .option('-p, --path <path>', 'Path to initialize', '.')
  .option(
    '--ides <ides...>',
    'IDEs to scaffold for (cursor, devin, claude, copilot, codex, gemini)',
  )
  .option(
    '--framework <framework>',
    'Project framework (react, vue, svelte, next, nuxt, remotion, expo, bun, node, cli, library, animation, games, none)',
    'none',
  )
  .option(
    '--footprint <footprint>',
    'Workspace footprint (minimal, standard, full)',
    'standard',
  )
  .option(
    '--minimal',
    'Create minimal .trellis metadata and skip existing-file indexing',
  )
  .option(
    '--index-workspace',
    'Index existing workspace files into the Trellis graph',
  )
  .option('--no-index', 'Skip indexing existing workspace files during init')
  .option('--no-interactive', 'Skip interactive prompts')
  .option(
    '--identity <identity>',
    'First-run onboarding: new (create identity), existing (pair a device), skip (stay anonymous)',
  )
  .option('--force-home', 'Allow initializing a Trellis repository at $HOME')
  .action(async (opts) => {
    try {
      const rootPath = resolve(opts.path);
      if (isHomePath(rootPath) && !opts.forceHome) {
        console.error(chalk.red('Refusing to initialize a Trellis repository at $HOME.'));
        console.error(
          chalk.dim('  Pick a project directory, or pass --force-home to override.'),
        );
        process.exit(1);
      }
      const indexWorkspace =
        opts.minimal || opts.index === false
          ? false
          : opts.indexWorkspace === true
            ? true
            : undefined;
      const footprint = opts.minimal ? 'minimal' : opts.footprint;

      if (TrellisVcsEngine.isRepo(rootPath)) {
        if (opts.indexWorkspace === true && indexWorkspace !== false) {
          const engine = new TrellisVcsEngine({
            rootPath,
            provenance: PROVENANCE.cli,
          });
          engine.open();
          let renderedProgress = false;
          const result = await engine.indexWorkspace({
            onProgress: (progress) => {
              renderedProgress = true;
              if (progress.phase === 'done') {
                process.stdout.write('\r\x1b[2K');
                return;
              }

              const label =
                progress.phase === 'discovering'
                  ? 'Discovering…'
                  : progress.phase === 'hashing'
                    ? 'Hashing…'
                    : progress.phase === 'scaffolding'
                      ? 'Scaffolding…'
                      : 'Scanning…';

              process.stdout.write(
                `\r\x1b[2K  ${chalk.dim(label)} ${progress.message}`,
              );
            },
          });

          if (renderedProgress) {
            process.stdout.write('\n');
          }

          console.log(chalk.green('✓ Indexed Trellis workspace'));
          console.log(`  ${chalk.dim('Path:')}           ${rootPath}`);
          console.log(
            `  ${chalk.dim('Files indexed:')}  ${result.filesIndexed}`,
          );
          console.log(`  ${chalk.dim('Ops created:')}    ${result.opsCreated}`);
          return;
        }

        console.log(chalk.yellow('Already a Trellis workspace.'));
        return;
      }

      const configResult = await runInit(rootPath, {
        interactive:
          process.stdout.isTTY && !process.argv.includes('--no-interactive'),
        ides: opts.ides,
        framework: opts.framework,
        footprint,
        indexWorkspace: indexWorkspace ?? false,
        explicitIndexWorkspace: opts.indexWorkspace === true,
        identity: opts.identity,
        forceHome: opts.forceHome === true,
      });

      console.log(chalk.green('✓ Initialized Trellis repository'));
      console.log(`  ${chalk.dim('Path:')}           ${rootPath}`);
      console.log(
        `  ${chalk.dim('Files indexed:')}  ${configResult.filesIndexed}`,
      );
      console.log(
        `  ${chalk.dim('Ops:')}            ${configResult.opsCreated} initial ${configResult.opsCreated === 1 ? 'operation' : 'operations'
        }`,
      );
      console.log(`  ${chalk.dim('Config:')}         .trellis/config.json`);
      console.log(`  ${chalk.dim('Op log:')}         .trellis/ops.json`);
      console.log(
        `  ${chalk.dim('Agent context:')}  .trellis/agents/AGENTS.md`,
      );
      const preInfer = await inferProjectContext(rootPath);
      if (preInfer.domain) {
        console.log(
          `  ${chalk.dim('Domain:')}         ${chalk.cyan(preInfer.domain)} ${chalk.dim('(inferred)')}`,
        );
      }
      if (preInfer.ecosystem && preInfer.ecosystem !== 'unknown') {
        console.log(`  ${chalk.dim('Ecosystem:')}      ${preInfer.ecosystem}`);
      }
      console.log();
      console.log(chalk.bold('Next steps (VCS):'));
      console.log();
      console.log(
        `  ${chalk.cyan('trellis status')}     Check repository status`,
      );
      console.log(`  ${chalk.cyan('trellis log')}        View recent history`);
      console.log(
        `  ${chalk.cyan('trellis branch')}     List or create branches`,
      );
      console.log(
        `  ${chalk.cyan('trellis milestone')}  Create narrative checkpoints`,
      );
      console.log(
        `  ${chalk.cyan('trellis garden')}     Discover abandoned work`,
      );
      console.log(
        `  ${chalk.cyan('trellis issue')}      Create and track issues`,
      );
      if (preInfer.confidence !== 'high') {
        console.log(
          `  ${chalk.cyan('trellis season')}     Enrich project context for agents`,
        );
      }
      console.log();
      console.log(chalk.bold('Semantic Substrate (Live local services):'));
      console.log();
      console.log(
        `  ${chalk.cyan('trellis web')}        Launch local web client / graph visualizer`,
      );
      console.log(
        `  ${chalk.cyan('trellis query')}      Run TQL semantic queries against your code graph`,
      );
      if (configResult.selectedIdes.length > 0) {
        console.log(
          `  ${chalk.cyan('Agent Rules')}       Active for ${chalk.bold(configResult.selectedIdes.join(', '))}. Agents will auto-detect the graph.`,
        );
      }
      console.log();
      if (configResult.indexWorkspace) {
        console.log(
          chalk.dim(
            'The causal stream is now active. Every file change will be tracked.',
          ),
        );
      } else {
        console.log(
          chalk.dim(
            'Minimal workspace initialized. Existing files were not indexed.',
          ),
        );
      }
    } catch (error) {
      handleCliError(error);
    }
  });

// ---------------------------------------------------------------------------
// trellis seed
// ---------------------------------------------------------------------------

program
  .command('seed')
  .description('Refresh agent context files with current project state')
  .option('-p, --path <path>', 'Repository path', '.')
  .option(
    '--ide <ide>',
    'IDE to update (cursor, devin, claude, copilot)',
    'none',
  )
  .option('-f, --force', 'Force rewrite even if files do not exist', false)
  .action(async (opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const ide = (opts.ide as IdeType) || 'none';
    const force = opts.force || false;

    console.log(chalk.dim('Seeding agent context...'));
    const result = await seedContext({ rootPath, ide, force });

    if (result.success) {
      console.log(chalk.green('✓ Context seeded'));
      console.log(
        `  ${chalk.dim('Files updated:')} ${result.filesUpdated.length}`,
      );
      for (const f of result.filesUpdated) {
        console.log(`    ${chalk.dim('-')} ${f}`);
      }
      console.log(`  ${chalk.dim('Timestamp:')} ${result.timestamp}`);
    } else {
      console.log(chalk.red('✗ Failed to seed context'));
    }
  });

// ---------------------------------------------------------------------------
// trellis repair
// ---------------------------------------------------------------------------

program
  .command('repair')
  .description(
    'Attempt to repair a corrupted .trellis/ops.json file (requires --confirm-destructive to rewrite)',
  )
  .option('-p, --path <path>', 'Repository path', '.')
  .option(
    '--confirm-destructive',
    'Allow journal truncate/restore writes (or set TRELLIS_CONFIRM_DESTRUCTIVE=1)',
  )
  .option(
    '--i-know',
    'Acknowledge remote backup may be stale (repair gate; or set TRELLIS_I_KNOW=1)',
  )
  .option('--no-from-mirror', 'Skip ~/.trellis/oplog-mirror restore attempt')
  .action((opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    console.log(chalk.yellow('Attempting to repair ops.json...'));
    try {
      const result = TrellisVcsEngine.repair(rootPath, {
        confirmDestructive: opts.confirmDestructive,
        iKnow: opts.iKnow,
        preferMirror: opts.fromMirror !== false,
      });

      if (result.mirrorRestored) {
        console.log(
          chalk.green(
            `✓ Restored ${result.mirrorRestored} ops from ~/.trellis/oplog-mirror before repair.`,
          ),
        );
      }

      if (result.lost === -1 && result.recovered === 0) {
        console.log(
          chalk.red('Repair failed — could not write recovered journal.'),
        );
      } else if (result.lost === -1) {
        console.log(
          chalk.yellow(
            `✓ Truncated corrupt tail — kept ${result.recovered} valid ops (.corrupted.<ts> backup written).`,
          ),
        );
      } else if (result.recovered > 0) {
        console.log(
          chalk.green(
            result.lost === 0
              ? `✓ Journal valid (${result.recovered} ops). No repair needed.`
              : `✓ Recovered ${result.recovered} ops.`,
          ),
        );
      } else {
        console.log(
          chalk.green('ops.json is already valid. No repair needed.'),
        );
      }
    } catch (err: any) {
      console.error(chalk.red(err?.message ?? String(err)));
      process.exitCode = 1;
    }
  });

// ---------------------------------------------------------------------------
// trellis status
// ---------------------------------------------------------------------------

program
  .command('status')
  .description('Show current repository status')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();
    const st = engine.status();

    console.log(chalk.bold('TrellisVCS Status'));
    console.log();
    console.log(`  ${chalk.dim('Branch:')}        ${chalk.cyan(st.branch)}`);
    console.log(`  ${chalk.dim('Total ops:')}     ${st.totalOps}`);
    console.log(`  ${chalk.dim('Tracked files:')} ${st.trackedFiles}`);

    if (st.lastOp) {
      console.log();
      console.log(
        `  ${chalk.dim('Last op:')}      ${chalk.yellow(st.lastOp.kind)}`,
      );
      console.log(`  ${chalk.dim('  at:')}          ${st.lastOp.timestamp}`);
      if (st.lastOp.vcs?.filePath) {
        console.log(
          `  ${chalk.dim('  file:')}        ${st.lastOp.vcs.filePath}`,
        );
      }
    }

    if (st.recentOps.length > 0) {
      console.log();
      console.log(chalk.dim('  Recent activity:'));
      // Show last 5 ops (excluding branch create for readability)
      const display = st.recentOps
        .filter((op) => op.kind !== 'vcs:branchCreate')
        .slice(-5);
      for (const op of display) {
        const kind = formatOpKind(op.kind);
        const file = op.vcs?.filePath ?? '';
        const time = formatRelativeTime(op.timestamp);
        console.log(`    ${kind} ${chalk.white(file)} ${chalk.dim(time)}`);
      }
    }
  });

// ---------------------------------------------------------------------------
// trellis log
// ---------------------------------------------------------------------------

program
  .command('log')
  .description('Show operation history')
  .option('-p, --path <path>', 'Repository path', '.')
  .option('-n, --limit <n>', 'Number of ops to show', '20')
  .option('-f, --file <file>', 'Filter by file path')
  .option('--remote <remote>', 'Filter by remote workspace')
  .option('--all', 'Include operations from all remotes')
  .action(async (opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();
    let ops = engine.log({
      limit: parseInt(opts.limit, 10),
      filePath: opts.file,
    });

    // Handle remote filtering
    if (opts.remote || opts.all) {
      const { RemoteManager } = await import('../federation/remote-manager.js');
      const remoteManager = new RemoteManager(join(rootPath, '.trellis'));

      if (opts.all) {
        // Get all remotes and filter ops from them
        const remotes = remoteManager.listRemotes();
        const remoteOps = ops.filter((op) =>
          op.facts?.some(
            (fact) =>
              fact.e === 'op' &&
              fact.a === 'remote' &&
              remotes.some((remote) => fact.v === remote.name),
          ),
        );

        if (opts.remote) {
          // Filter by specific remote when --all is also used
          ops = remoteOps.filter((op) =>
            op.facts?.some(
              (fact) =>
                fact.e === 'op' &&
                fact.a === 'remote' &&
                fact.v === opts.remote,
            ),
          );
        } else {
          ops = remoteOps;
        }
      } else if (opts.remote) {
        // Filter by specific remote only
        ops = ops.filter((op) =>
          op.facts?.some(
            (fact) =>
              fact.e === 'op' && fact.a === 'remote' && fact.v === opts.remote,
          ),
        );
      }
    }

    if (ops.length === 0) {
      console.log(chalk.dim('No operations found.'));
      return;
    }

    // Group by remote for display
    const groupedOps =
      opts.all || opts.remote
        ? ops.reduce(
          (groups, op) => {
            const remoteFact = op.facts?.find(
              (fact) => fact.e === 'op' && fact.a === 'remote',
            );
            const remote = remoteFact ? (remoteFact.v as string) : 'local';
            if (!groups[remote]) groups[remote] = [];
            groups[remote].push(op);
            return groups;
          },
          {} as Record<string, typeof ops>,
        )
        : { local: ops };

    console.log(chalk.bold(`Causal Stream — ${ops.length} ops`));
    console.log();

    for (const [remote, remoteOps] of Object.entries(groupedOps)) {
      if (opts.all || opts.remote) {
        console.log(chalk.cyan(`${remote === 'local' ? 'Local' : remote}:`));
      }

      for (const op of remoteOps.reverse()) {
        const kind = formatOpKind(op.kind);
        const hash = chalk.dim(op.hash.slice(0, 28) + '…');
        const time = formatRelativeTime(op.timestamp);
        const file = op.vcs?.filePath ? chalk.white(op.vcs.filePath) : '';
        const rename = op.vcs?.oldFilePath
          ? chalk.dim(` (from ${op.vcs.oldFilePath})`)
          : '';

        console.log(`  ${hash} ${kind} ${file}${rename} ${chalk.dim(time)}`);
      }

      if (opts.all || opts.remote) {
        console.log();
      }
    }
  });

// ---------------------------------------------------------------------------
// trellis files
// ---------------------------------------------------------------------------

program
  .command('files')
  .description('List all tracked files')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();
    const files = engine.trackedFiles();

    if (files.length === 0) {
      console.log(chalk.dim('No tracked files.'));
      return;
    }

    console.log(chalk.bold(`Tracked Files — ${files.length}`));
    console.log();

    for (const f of files.sort((a, b) => a.path.localeCompare(b.path))) {
      const hash = f.contentHash
        ? chalk.dim(f.contentHash.slice(0, 12))
        : chalk.dim('(no hash)');
      console.log(`  ${hash} ${f.path}`);
    }
  });

// ---------------------------------------------------------------------------
// trellis watch
// ---------------------------------------------------------------------------

program
  .command('watch')
  .description('Start file watcher (foreground, Ctrl+C to stop)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();
    await engine.syncEnvLaneFromEnv();

    const laneId = engine.getActiveLaneId();
    console.log(
      chalk.green('✓ Watching for changes…') + chalk.dim(' (Ctrl+C to stop)'),
    );
    if (laneId) {
      console.log(chalk.dim(`  Lane: ${laneId} (writes → lane journal)`));
    }
    console.log();

    // Override engine's watch to add logging
    const originalWatch = engine.watch.bind(engine);
    engine.watch();

    // Keep process alive
    process.on('SIGINT', () => {
      engine.stop();
      console.log();
      console.log(chalk.dim('Watcher stopped.'));
      process.exit(0);
    });
  });

// ---------------------------------------------------------------------------
// trellis import
// ---------------------------------------------------------------------------

program
  .command('import')
  .description('Import from an existing Git repository')
  .requiredOption('--from <path>', 'Path to the Git repository to import from')
  .option('-p, --path <path>', 'Target TrellisVCS repository path', '.')
  .action(async (opts) => {
    const from = resolve(opts.from);
    const to = resolve(opts.path);

    console.log(chalk.dim(`Importing from Git: ${from}`));
    console.log(chalk.dim(`Target: ${to}`));
    console.log();

    try {
      const result = await importFromGit({
        from,
        to,
        onProgress: (p) => {
          if (p.phase === 'reading') {
            process.stdout.write(`\r  ${chalk.dim('Reading…')} ${p.message}`);
          } else if (p.phase === 'importing') {
            process.stdout.write(
              `\r  ${chalk.dim('Importing…')} ${p.current}/${p.total} commits`,
            );
          } else {
            process.stdout.write('\n');
          }
        },
      });

      console.log();
      console.log(chalk.green('✓ Git import complete'));
      console.log(`  ${chalk.dim('Commits:')}    ${result.commitsImported}`);
      console.log(`  ${chalk.dim('Ops:')}        ${result.opsCreated}`);
      console.log(`  ${chalk.dim('Files:')}      ${result.filesTracked}`);
      console.log(
        `  ${chalk.dim('Branches:')}   ${result.branches.join(', ')}`,
      );
      console.log(
        `  ${chalk.dim('Duration:')}   ${(result.duration / 1000).toFixed(1)}s`,
      );
      console.log();
      console.log(
        chalk.dim(
          'Run `trellis status` or `trellis log` to explore the imported history.',
        ),
      );
    } catch (err: any) {
      console.error(chalk.red(`\nImport failed: ${err.message}`));
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// trellis import-git-bug (ADR 0049)
// ---------------------------------------------------------------------------

program
  .command('import-git-bug')
  .description('Import git-bug issues (refs/bugs/*) into this Trellis repo (ADR 0049)')
  .requiredOption('--from <path>', 'Path to the Git repository containing git-bug data')
  .option('-p, --path <path>', 'Target TrellisVCS repository path', '.')
  .action(async (opts) => {
    const from = resolve(opts.from);
    const rootPath = resolveRepoRoot(opts.path);

    if (!TrellisVcsEngine.isRepo(rootPath)) {
      console.error(chalk.red(`\nNot a TrellisVCS repository: ${rootPath}`));
      process.exit(1);
    }

    console.log(chalk.dim(`Importing git-bug data from: ${from}`));
    console.log(chalk.dim(`Target: ${rootPath}`));
    console.log();

    try {
      const engine = new TrellisVcsEngine({ rootPath, provenance: PROVENANCE.cli });
      engine.open();
      const result = await importGitBug(engine.capabilityContext(), { repoPath: from });

      console.log(chalk.green('✓ git-bug import complete'));
      console.log(`  ${chalk.dim('Integration:')}    ${result.integrationId}`);
      console.log(`  ${chalk.dim('Issues:')}         ${result.issuesImported}`);
      console.log(`  ${chalk.dim('Ops:')}            ${result.opsCreated}`);
      console.log(`  ${chalk.dim('Comments:')}       ${result.commentsCreated}`);
      console.log(`  ${chalk.dim('Skipped:')}        ${result.skipped}`);
      console.log();
    } catch (err: any) {
      console.error(chalk.red(`\ngit-bug import failed: ${err.message}`));
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// trellis import-github (ADR-0036 §3)
// ---------------------------------------------------------------------------

program
  .command('import-github')
  .description('Import GitHub issues into this Trellis repo (ADR-0036 §3, read-only)')
  .requiredOption('--repo <owner/name>', 'GitHub repository')
  .option('-p, --path <path>', 'Target TrellisVCS repository path', '.')
  .action(async (opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    if (!TrellisVcsEngine.isRepo(rootPath)) {
      console.error(chalk.red(`\nNot a TrellisVCS repository: ${rootPath}`));
      process.exit(1);
    }

    console.log(chalk.dim(`Importing GitHub issues from: ${opts.repo}`));
    console.log(chalk.dim(`Target: ${rootPath}`));
    console.log();

    try {
      const engine = new TrellisVcsEngine({ rootPath, provenance: PROVENANCE.cli });
      engine.open();
      const result = await importGitHub(engine.capabilityContext(), { repo: opts.repo });

      console.log(chalk.green('✓ GitHub import complete'));
      console.log(`  ${chalk.dim('Integration:')}    ${result.integrationId}`);
      console.log(`  ${chalk.dim('Issues:')}         ${result.issuesImported}`);
      console.log(`  ${chalk.dim('Ops:')}            ${result.opsCreated}`);
      console.log(`  ${chalk.dim('Comments:')}       ${result.commentsCreated}`);
      console.log(`  ${chalk.dim('Skipped:')}        ${result.skipped}`);
      console.log();
    } catch (err: any) {
      console.error(chalk.red(`\nGitHub import failed: ${err.message}`));
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// trellis export
// ---------------------------------------------------------------------------

program
  .command('export')
  .description('Export milestones to a Git repository')
  .requiredOption('--to <path>', 'Path to the target Git repository')
  .option('-p, --path <path>', 'Source TrellisVCS repository path', '.')
  .option('--author-name <name>', 'Author name for Git commits')
  .option('--author-email <email>', 'Author email for Git commits')
  .action(async (opts) => {
    const from = resolveRepoRoot(opts.path);
    const to = resolve(opts.to);

    console.log(chalk.dim(`Exporting from: ${from}`));
    console.log(chalk.dim(`Target Git repo: ${to}`));
    console.log();

    try {
      const result = await exportToGit({
        from,
        to,
        authorName: opts.authorName,
        authorEmail: opts.authorEmail,
        onProgress: (p) => {
          if (p.phase === 'preparing') {
            console.log(`  ${chalk.dim(p.message)}`);
          } else if (p.phase === 'exporting') {
            process.stdout.write(
              `\r  ${chalk.dim('Exporting…')} ${p.current}/${p.total} milestones`,
            );
          } else {
            process.stdout.write('\n');
          }
        },
      });

      console.log();
      console.log(chalk.green('✓ Git export complete'));
      console.log(`  ${chalk.dim('Milestones:')} ${result.milestonesExported}`);
      console.log(`  ${chalk.dim('Commits:')}    ${result.commitsCreated}`);
      console.log(
        `  ${chalk.dim('Duration:')}   ${(result.duration / 1000).toFixed(1)}s`,
      );
    } catch (err: any) {
      console.error(chalk.red(`\nExport failed: ${err.message}`));
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// trellis git — mirror integration to main (git adapter)
// ---------------------------------------------------------------------------

const gitCmd = program
  .command('git')
  .description(
    'Git mirror adapter — Trellis owns semantics, git is downstream',
  );

gitCmd
  .command('sync')
  .description('Mirror Trellis integration state to the primary git branch')
  .option('-p, --path <path>', 'Repository path', '.')
  .option('--push', 'Push to configured remote after commit')
  .option('-m, --message <msg>', 'Commit message override')
  .action(async (opts) => {
    const rootPath = resolveRepoRoot(opts.path);
    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const result = await engine.syncGitIntegration({
      message: opts.message,
      push: opts.push,
      force: true,
    });

    if (result.committed) {
      console.log(
        chalk.green(
          `✓ Git sync committed ${result.commitHash?.slice(0, 12) ?? ''}`,
        ),
      );
      if (result.pushed) {
        console.log(chalk.green('✓ Pushed to remote'));
      }
    } else {
      console.log(chalk.dim('Git working tree already matches integration'));
      if (result.pushed) {
        console.log(chalk.green('✓ Pushed to remote'));
      }
    }
  });

// ---------------------------------------------------------------------------
// trellis git journal catch-up — absorb working-tree drift into the op-log
// ---------------------------------------------------------------------------

gitCmd
  .command('journal')
  .description('Op-log journal operations')
  .command('catch-up')
  .description(
    'Scan the working tree and journal any disk→op-log divergence as ops (refuses silently if unreconcilable)',
  )
  .option('-p, --path <path>', 'Repository path', '.')
  .option('-b, --branch <name>', 'Branch to advance head to last journaled op')
  .option('--json', 'Emit machine-readable JSON (no color)')
  .option(
    '--deadline <ms>',
    'Abort with exit code 2 after this many ms (0 = no deadline)',
    '120000',
  )
  .option('--force-home', 'Allow journaling $HOME')
  .action(async (opts) => {
    const rootPath = resolveRepoRoot(opts.path);
    if (isHomePath(rootPath) && !opts.forceHome) {
      console.error(chalk.red('Refusing to journal $HOME.'));
      console.error(
        chalk.dim('  Pass a project root, or use --force-home to override.'),
      );
      process.exit(1);
    }
    const emit = (payload: Record<string, unknown>, text: string) => {
      if (opts.json) console.log(JSON.stringify(payload));
      else console.error(chalk.dim(text));
    };

    // Hooks spawn this after every agent tool call: one scan per repo at a
    // time, a hard deadline, and an explicit exit so nothing lingers.
    const release = tryAcquireCatchUpLock(join(rootPath, '.trellis'));
    if (!release) {
      emit({ skipped: 'busy' }, 'Another catch-up is running for this repo; skipped');
      process.exit(0);
    }
    const deadlineMs = Number(opts.deadline);
    if (!Number.isFinite(deadlineMs) || deadlineMs < 0) {
      release();
      console.error(chalk.red(`Invalid --deadline: ${opts.deadline}`));
      process.exit(1);
    }
    if (deadlineMs > 0) {
      setTimeout(() => {
        release();
        emit(
          { aborted: 'deadline', deadlineMs },
          `Catch-up aborted after ${deadlineMs}ms (--deadline)`,
        );
        process.exit(2);
      }, deadlineMs);
    }
    process.once('SIGTERM', () => {
      release();
      process.exit(143);
    });

    let exitCode = 0;
    try {
    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const result = await engine.journalWorkingTreeToOps({
      branch: opts.branch,
      onProgress: opts.json
        ? undefined
        : (p) => {
          if (p.phase === 'scanning') {
            process.stderr.write(
              `\r  ${chalk.dim('Scanning…')} ${p.current}/${p.total}`,
            );
          } else if (p.phase === 'journaling') {
            process.stderr.write(
              `\r  ${chalk.dim('Journaling…')} ${p.message}`,
            );
          } else if (p.phase === 'done') {
            process.stderr.write('\n');
          }
        },
    });

    if (opts.json) {
      console.log(JSON.stringify(result));
    } else {
      if (result.journaled > 0) {
        console.log(
          chalk.green(`✓ Journaled ${result.journaled} op(s) from working tree`),
        );
      } else {
        console.log(chalk.dim('Working tree already matches op-log'));
      }
      if (result.unreconciled.length > 0) {
        console.error(
          chalk.yellow(
            `⚠ ${result.unreconciled.length} path(s) unreconciled: ${result.unreconciled.join(', ')}`,
          ),
        );
        exitCode = 1;
      }
    }
    } finally {
      release();
    }
    // The engine keeps handles open (no close()); without this the process
    // never exits and every hook-spawned catch-up leaks.
    process.exit(exitCode);
  });

// ---------------------------------------------------------------------------
// trellis branch
// ---------------------------------------------------------------------------

program
  .command('branch')
  .description('Manage branches')
  .argument(
    '[action]',
    '"list", "create <name>", "switch <name>", "delete <name>", or a branch name to switch to (creating it if absent)',
  )
  .argument('[name]', 'Branch name (for create/switch/delete)')
  .option('-d, --delete <name>', 'Delete a branch')
  .option('-l, --list', 'List all branches')
  .option('--json', 'Emit machine-readable JSON (no color)')
  .option('-p, --path <path>', 'Repository path', '.')
  .option(
    '--confirm-destructive',
    'Allow branch delete (or set TRELLIS_CONFIRM_DESTRUCTIVE=1)',
  )
  .action(async (action, name, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const fail = (message: string): never => {
      console.error(chalk.red(message));
      process.exit(1);
    };

    const showList = () => {
      const branches = engine.listBranches();
      if (branches.length === 0) {
        if (opts.json) {
          console.log(JSON.stringify({ branches: [] }, null, 2));
        } else {
          console.log(chalk.dim('No branches'));
        }
        return;
      }

      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              branches: branches.map((b) => ({
                name: b.name,
                isCurrent: b.isCurrent,
                createdAt: b.createdAt ?? null,
              })),
            },
            null,
            2,
          ),
        );
        return;
      }

      console.log(chalk.bold('Branches\n'));
      for (const b of branches) {
        const marker = b.isCurrent ? chalk.green('* ') : '  ';
        const label = b.isCurrent ? chalk.green(b.name) : b.name;
        const age = b.createdAt
          ? chalk.dim(formatRelativeTime(b.createdAt))
          : '';
        console.log(`${marker}${label} ${age}`);
      }
    };

    const switchTo = (target: string) => {
      try {
        engine.switchBranch(target);
        console.log(chalk.green(`✓ Switched to branch '${target}'`));
      } catch (err: any) {
        fail(err.message);
      }
    };

    const create = async (target: string) => {
      try {
        await engine.createBranch(target);
        engine.switchBranch(target);
        console.log(chalk.green(`✓ Created and switched to branch '${target}'`));
      } catch (err: any) {
        fail(err.message);
      }
    };

    const remove = async (target: string) => {
      try {
        requireDestructiveConfirm({
          action: 'branch-delete',
          confirmDestructive: opts.confirmDestructive,
        });
        await engine.deleteBranch(target);
        console.log(chalk.green(`✓ Deleted branch '${target}'`));
      } catch (err: any) {
        fail(err.message);
      }
    };

    if (opts.delete) {
      await remove(opts.delete);
      return;
    }

    // Verbs win over bare names, so `branch list` lists instead of creating a
    // branch called "list". A branch that genuinely needs a verb for its name
    // is still reachable through the explicit `branch create <name>` form.
    switch (action) {
      case 'list':
      case 'ls':
        showList();
        return;
      case 'create':
        if (!name) fail('Usage: trellis branch create <name>');
        await create(name);
        return;
      case 'switch':
        if (!name) fail('Usage: trellis branch switch <name>');
        if (!engine.listBranches().some((b) => b.name === name)) {
          fail(`No such branch: '${name}' (create it with: branch create ${name})`);
        }
        switchTo(name);
        return;
      case 'delete':
        if (!name) fail('Usage: trellis branch delete <name>');
        await remove(name);
        return;
    }

    if (name) {
      fail(`Unknown action: '${action}' (expected list, create, switch, or delete)`);
    }

    // Bare `branch <name>` stays a switch-or-create shorthand.
    if (action) {
      const exists = engine.listBranches().some((b) => b.name === action);
      if (exists) {
        switchTo(action);
      } else {
        await create(action);
      }
      return;
    }

    showList();
  });

// ---------------------------------------------------------------------------
// trellis milestone
// ---------------------------------------------------------------------------

program
  .command('milestone')
  .description('Create or list milestones')
  .argument('[action]', '"create" or "list" (default: list)')
  .option('-m, --message <message>', 'Milestone message')
  .option('--from <hash>', 'Start op hash for the milestone range')
  .option('--to <hash>', 'End op hash for the milestone range')
  .option(
    '--commit',
    'Auto-commit to git using the milestone message (integration only)',
  )
  .option('--json', 'Emit machine-readable JSON (no color)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (action, opts) => {
    requireKnownAction(action, ['create', 'list']);

    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    if (action === 'create') {
      if (!opts.message) {
        console.error(
          chalk.red('Milestone message is required: --message "..."'),
        );
        process.exit(1);
      }

      let op: Awaited<ReturnType<typeof engine.createMilestone>>;
      try {
        op = await engine.createMilestone(opts.message, {
          fromOpHash: opts.from,
          toOpHash: opts.to,
        });
        console.log(chalk.green(`✓ Milestone created`));
        console.log(`  ${chalk.dim('ID:')}      ${op.vcs?.milestoneId}`);
        console.log(`  ${chalk.dim('Message:')} ${opts.message}`);
        console.log(`  ${chalk.dim('Hash:')}    ${op.hash.slice(0, 32)}…`);
      } catch (err: any) {
        console.error(chalk.red(`Failed: ${err.message}`));
        process.exit(1);
      }

      // Auto-commit: a milestone IS the unit of shipping. Reuses the
      // existing incremental git sync so history is not rebuilt/duplicated.
      // Integration-only: never commit lane-local work prematurely.
      const autoCommit = opts.commit || engine.milestoneAutoCommit;
      if (autoCommit) {
        const laneId = engine.getActiveLaneId() ?? process.env.TRELLIS_LANE_ID;
        if (laneId) {
          console.log(
            chalk.yellow(
              `⚠ Skipped auto-commit: lane '${laneId}' active. Promote the lane, then commit.`,
            ),
          );
        } else {
          const sync = await engine.syncGitIntegration({
            message: opts.message,
            force: true,
          });
          if (sync.committed) {
            console.log(
              chalk.green(
                `✓ Committed to git: ${sync.commitHash?.slice(0, 12) ?? ''}`,
              ),
            );
          } else {
            console.log(
              chalk.dim('Git working tree already matches integration.'),
            );
          }
        }
      }
      return;
    }

    // List (default)
    const milestones = engine.listMilestones();
    if (milestones.length === 0) {
      if (opts.json) {
        console.log(JSON.stringify({ milestones: [] }, null, 2));
      } else {
        console.log(chalk.dim('No milestones'));
      }
      return;
    }

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            milestones: milestones.map((m) => ({
              id: m.id,
              message: m.message ?? null,
              createdAt: m.createdAt ?? null,
              affectedFiles: m.affectedFiles ?? [],
            })),
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(chalk.bold(`Milestones (${milestones.length})\n`));
    for (const m of milestones) {
      const age = m.createdAt ? formatRelativeTime(m.createdAt) : '';
      console.log(
        `  ${chalk.cyan('★')} ${chalk.bold(m.message ?? '(no message)')}`,
      );
      console.log(`    ${chalk.dim('ID:')} ${m.id}  ${chalk.dim(age)}`);
      if (m.affectedFiles.length > 0) {
        console.log(
          `    ${chalk.dim('Files:')} ${m.affectedFiles.slice(0, 5).join(', ')}${m.affectedFiles.length > 5 ? ` +${m.affectedFiles.length - 5} more` : ''}`,
        );
      }
      console.log();
    }
  });

// ---------------------------------------------------------------------------
// trellis checkpoint
// ---------------------------------------------------------------------------

program
  .command('checkpoint')
  .description('Create or list checkpoints')
  .argument('[action]', '"create" or "list" (default: list)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (action, opts) => {
    requireKnownAction(action, ['create', 'list']);

    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    if (action === 'create') {
      try {
        const op = await engine.createCheckpoint('manual');
        console.log(chalk.green(`✓ Checkpoint created`));
        console.log(`  ${chalk.dim('Hash:')}    ${op.hash.slice(0, 32)}…`);
        console.log(`  ${chalk.dim('Trigger:')} manual`);
      } catch (err: any) {
        console.error(chalk.red(`Failed: ${err.message}`));
        process.exit(1);
      }
      return;
    }

    // List (default)
    const checkpoints = engine.listCheckpoints();
    if (checkpoints.length === 0) {
      console.log(chalk.dim('No checkpoints'));
      return;
    }

    console.log(chalk.bold(`Checkpoints (${checkpoints.length})\n`));
    for (const cp of checkpoints) {
      const age = cp.createdAt ? formatRelativeTime(cp.createdAt) : '';
      console.log(
        `  ${chalk.dim('●')} ${cp.id.slice(0, 32)}  ${chalk.dim(cp.trigger ?? '')}  ${chalk.dim(age)}`,
      );
    }
  });

// ---------------------------------------------------------------------------
// trellis diff
// ---------------------------------------------------------------------------

program
  .command('diff')
  .description('Show file-level diff between two points in history')
  .argument('[from]', 'Starting op hash or milestone ID')
  .argument('[to]', 'Ending op hash (default: current head)')
  .option('-p, --path <path>', 'Repository path', '.')
  .option('--stat', 'Show only summary stats')
  .action((from, to, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    let result;
    if (from && to) {
      result = engine.diffOps(from, to);
    } else if (from) {
      result = engine.diffFromOp(from);
    } else {
      // Diff from the first op to HEAD
      const ops = engine.getOps();
      if (ops.length < 2) {
        console.log(chalk.dim('Not enough history to diff.'));
        return;
      }
      result = engine.diffOps(ops[0].hash, ops[ops.length - 1].hash);
    }

    if (result.diffs.length === 0) {
      console.log(chalk.dim('No differences.'));
      return;
    }

    // Stats
    const s = result.stats;
    console.log(
      `${chalk.green(`+${s.added} added`)}  ${chalk.yellow(`~${s.modified} modified`)}  ${chalk.red(`-${s.removed} removed`)}${s.renamed ? `  ${chalk.blue(`→${s.renamed} renamed`)}` : ''}`,
    );
    console.log();

    if (opts.stat) return;

    // Detailed output
    for (const diff of result.diffs) {
      switch (diff.kind) {
        case 'fileAdded':
          console.log(`${chalk.green('+ ' + diff.path)}`);
          break;
        case 'fileDeleted':
          console.log(`${chalk.red('- ' + diff.path)}`);
          break;
        case 'fileRenamed':
          console.log(`${chalk.blue(`→ ${diff.oldPath} → ${diff.path}`)}`);
          break;
        case 'fileModified':
          console.log(`${chalk.yellow('~ ' + diff.path)}`);
          if (diff.unifiedDiff) {
            for (const line of diff.unifiedDiff.split('\n')) {
              if (line.startsWith('+')) {
                console.log(chalk.green(line));
              } else if (line.startsWith('-')) {
                console.log(chalk.red(line));
              } else if (line.startsWith('@@')) {
                console.log(chalk.cyan(line));
              } else {
                console.log(chalk.dim(line));
              }
            }
          }
          break;
      }
      console.log();
    }
  });

// ---------------------------------------------------------------------------
// trellis merge
// ---------------------------------------------------------------------------

program
  .command('merge')
  .description('Merge a branch into the current branch')
  .argument('<branch>', 'Source branch to merge')
  .option('-p, --path <path>', 'Repository path', '.')
  .option('--dry-run', 'Preview merge without applying changes')
  .action((branch, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const result = engine.mergeBranch(branch);

    if (result.clean) {
      console.log(chalk.green('✓ Merge completed cleanly'));
    } else {
      console.log(
        chalk.yellow(`⚠ Merge has ${result.conflicts.length} conflict(s)`),
      );
    }

    const s = result.stats;
    console.log(`  ${chalk.dim('Modified:')}   ${s.modified}`);
    console.log(`  ${chalk.dim('Deleted:')}    ${s.deleted}`);
    console.log(`  ${chalk.dim('Conflicted:')} ${s.conflicted}`);

    if (result.conflicts.length > 0) {
      console.log();
      console.log(chalk.bold('Conflicts:'));
      for (const c of result.conflicts) {
        console.log(`  ${chalk.red('✗')} ${c.path} (${c.kind})`);
      }
    }

    if (opts.dryRun) {
      console.log();
      console.log(chalk.dim('(dry run — no changes applied)'));
    }
  });

// ---------------------------------------------------------------------------
// trellis parse
// ---------------------------------------------------------------------------

program
  .command('parse')
  .description('Parse a file into AST-level semantic entities')
  .argument('<file>', 'File to parse')
  .option('-p, --path <path>', 'Repository path', '.')
  .action((file, opts) => {
    const rootPath = resolveRepoRoot(opts.path);
    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const { readFileSync } = require('fs');
    const filePath = resolve(file);
    const content = readFileSync(filePath, 'utf-8');
    const result = engine.parseFile(content, file);

    if (!result) {
      console.log(chalk.dim(`No parser available for: ${file}`));
      return;
    }

    console.log(chalk.bold(`Parse: ${file}\n`));
    console.log(`  ${chalk.dim('Language:')}     ${result.language}`);
    console.log(
      `  ${chalk.dim('Declarations:')} ${result.declarations.length}`,
    );
    console.log(`  ${chalk.dim('Imports:')}      ${result.imports.length}`);
    console.log(`  ${chalk.dim('Exports:')}      ${result.exports.length}`);

    if (result.declarations.length > 0) {
      console.log();
      console.log(chalk.bold('Declarations:'));
      for (const d of result.declarations) {
        console.log(
          `  ${chalk.cyan(d.kind.padEnd(14))} ${chalk.bold(d.name)}${d.children.length ? ` (${d.children.length} members)` : ''}`,
        );
        for (const child of d.children) {
          console.log(`    ${chalk.dim(child.kind.padEnd(14))} ${child.name}`);
        }
      }
    }

    if (result.imports.length > 0) {
      console.log();
      console.log(chalk.bold('Imports:'));
      for (const imp of result.imports) {
        const specs =
          imp.specifiers.length > 0 ? ` { ${imp.specifiers.join(', ')} }` : '';
        console.log(
          `  ${chalk.dim('from')} ${chalk.yellow(imp.source)}${specs}`,
        );
      }
    }
  });

// ---------------------------------------------------------------------------
// trellis sdiff (semantic diff)
// ---------------------------------------------------------------------------

program
  .command('sdiff')
  .description('Show semantic diff between two versions of a file')
  .argument('<fileA>', 'Old version of the file')
  .argument('<fileB>', 'New version of the file')
  .option('-p, --path <path>', 'Repository path', '.')
  .action((fileA, fileB, opts) => {
    const rootPath = resolveRepoRoot(opts.path);
    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const { readFileSync } = require('fs');
    const oldContent = readFileSync(resolve(fileA), 'utf-8');
    const newContent = readFileSync(resolve(fileB), 'utf-8');
    const patches = engine.semanticDiff(oldContent, newContent, fileA);

    if (patches.length === 0) {
      console.log(chalk.dim('No semantic differences.'));
      return;
    }

    console.log(chalk.bold(`Semantic diff: ${fileA} → ${fileB}\n`));
    console.log(`  ${chalk.dim('Patches:')} ${patches.length}\n`);

    for (const patch of patches) {
      switch (patch.kind) {
        case 'symbolAdd':
          console.log(
            `  ${chalk.green('+')} ${chalk.green(`${patch.entity.kind}: ${patch.entity.name}`)}`,
          );
          break;
        case 'symbolRemove':
          console.log(
            `  ${chalk.red('-')} ${chalk.red(`${patch.entityName}`)} (removed)`,
          );
          break;
        case 'symbolModify':
          console.log(
            `  ${chalk.yellow('~')} ${chalk.yellow(patch.entityName)} (modified)`,
          );
          break;
        case 'symbolRename':
          console.log(
            `  ${chalk.blue('\u2192')} ${chalk.blue(`${patch.oldName} \u2192 ${patch.newName}`)} (renamed)`,
          );
          break;
        case 'importAdd':
          console.log(
            `  ${chalk.green('+')} import from ${chalk.yellow(patch.source)}`,
          );
          break;
        case 'importRemove':
          console.log(
            `  ${chalk.red('-')} import from ${chalk.yellow(patch.source)}`,
          );
          break;
        case 'importModify':
          console.log(
            `  ${chalk.yellow('~')} import from ${chalk.yellow(patch.source)} (specifiers changed)`,
          );
          break;
        case 'exportAdd':
          console.log(`  ${chalk.green('+')} export ${chalk.bold(patch.name)}`);
          break;
        case 'exportRemove':
          console.log(`  ${chalk.red('-')} export ${chalk.bold(patch.name)}`);
          break;
        case 'symbolMove':
          console.log(
            `  ${chalk.blue('\u2192')} ${chalk.blue(patch.entityName)} moved ${patch.oldFile} \u2192 ${patch.newFile}`,
          );
          break;
      }
    }
  });

// ---------------------------------------------------------------------------
// trellis sync
// ---------------------------------------------------------------------------

program
  .command('sync')
  .description('Sync operations with another TrellisVCS repository')
  .argument(
    '[action]',
    '"push", "pull", "status", or "reconcile" (default: status)',
  )
  .option('-p, --path <path>', 'Local repository path', '.')
  .option('--remote <remote>', 'Remote repository path')
  .action((action, opts) => {
    // push and pull are documented but unbuilt; they fall through to the
    // transport-pending notice below rather than being rejected here.
    requireKnownAction(action, ['push', 'pull', 'status', 'reconcile']);

    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();
    const ops = engine.getOps();

    if (action === 'status' || !action) {
      console.log(chalk.bold('Sync Status\n'));
      console.log(`  ${chalk.dim('Local ops:')}  ${ops.length}`);
      console.log(
        `  ${chalk.dim('Head:')}       ${ops.length > 0 ? ops[ops.length - 1].hash.slice(0, 16) + '\u2026' : '(none)'}`,
      );
      console.log(`  ${chalk.dim('Branch:')}     ${engine.getCurrentBranch()}`);
      return;
    }

    if (action === 'reconcile' && opts.remote) {
      const remotePath = resolve(opts.remote);
      if (!TrellisVcsEngine.isRepo(remotePath)) {
        console.error(chalk.red(`Not a TrellisVCS repository: ${remotePath}`));
        process.exit(1);
      }

      const remoteEngine = new TrellisVcsEngine({
        rootPath: remotePath,
        provenance: PROVENANCE.cli,
      });
      remoteEngine.open();
      const remoteOps = remoteEngine.getOps();

      const { reconcile } = require('../sync/reconciler.js');
      const result = reconcile(ops, remoteOps);

      console.log(chalk.bold('Reconcile Result\n'));
      console.log(`  ${chalk.dim('Merged ops:')}    ${result.merged.length}`);
      console.log(`  ${chalk.dim('Unique local:')} ${result.uniqueToA.length}`);
      console.log(
        `  ${chalk.dim('Unique remote:')} ${result.uniqueToB.length}`,
      );
      console.log(
        `  ${chalk.dim('Fork point:')}   ${result.forkPoint?.slice(0, 16) ?? '(none)'}`,
      );
      console.log(
        `  ${chalk.dim('Clean:')}        ${result.clean ? chalk.green('yes') : chalk.red('no')}`,
      );

      if (result.conflicts.length > 0) {
        console.log();
        console.log(chalk.bold('Conflicts:'));
        for (const c of result.conflicts) {
          console.log(`  ${chalk.red('\u2717')} ${c.filePath}: ${c.reason}`);
        }
      }
      return;
    }

    console.log(
      chalk.dim('Use --remote <path> with reconcile to compare repositories.'),
    );
    console.log(
      chalk.dim('Full peer sync requires a transport layer (coming soon).'),
    );
  });

// ---------------------------------------------------------------------------
// trellis garden
// ---------------------------------------------------------------------------

program
  .command('garden')
  .description('Explore the Idea Garden — abandoned work clusters')
  .argument(
    '[action]',
    '"list", "show <id>", "search", "revive <id>", or "stats" (default: list)',
  )
  .argument('[id]', 'Cluster ID (for show/revive)')
  .option('-p, --path <path>', 'Repository path', '.')
  .option('-f, --file <file>', 'Filter by file path')
  .option('-k, --keyword <keyword>', 'Filter by keyword')
  .option('-s, --status <status>', 'Filter by status (abandoned|draft|revived)')
  .option('-n, --limit <n>', 'Max results', parseInt as any)
  .option('--json', 'Emit machine-readable JSON (no color)')
  .action((action, id, opts) => {
    requireKnownAction(action, ['list', 'show', 'search', 'revive', 'stats']);

    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();
    const garden = engine.garden();

    if (action === 'stats') {
      const s = garden.stats();
      console.log(chalk.bold('Idea Garden Stats\n'));
      console.log(`  ${chalk.dim('Total clusters:')} ${s.total}`);
      console.log(`  ${chalk.dim('Abandoned:')}      ${s.abandoned}`);
      console.log(`  ${chalk.dim('Draft:')}          ${s.draft}`);
      console.log(`  ${chalk.dim('Revived:')}        ${s.revived}`);
      console.log(`  ${chalk.dim('Total ops:')}      ${s.totalOps}`);
      console.log(`  ${chalk.dim('Total files:')}    ${s.totalFiles}`);
      return;
    }

    if (action === 'show') {
      if (!id) {
        console.error(chalk.red('Usage: trellis garden show <cluster-id>'));
        process.exit(1);
      }
      const cluster = garden.getCluster(id);
      if (!cluster) {
        console.error(chalk.red(`Cluster not found: ${id}`));
        process.exit(1);
      }

      console.log(chalk.bold(`Cluster: ${cluster.id}\n`));
      console.log(
        `  ${chalk.dim('Status:')}     ${formatClusterStatus(cluster.status)}`,
      );
      console.log(`  ${chalk.dim('Detected by:')} ${cluster.detectedBy}`);
      console.log(`  ${chalk.dim('Created:')}    ${cluster.createdAt}`);
      console.log(`  ${chalk.dim('Abandoned:')}  ${cluster.abandonedAt}`);
      console.log(`  ${chalk.dim('Ops:')}        ${cluster.ops.length}`);
      console.log(
        `  ${chalk.dim('Files:')}      ${cluster.affectedFiles.join(', ')}`,
      );
      if (cluster.estimatedIntent) {
        console.log(`  ${chalk.dim('Intent:')}     ${cluster.estimatedIntent}`);
      }
      console.log();
      console.log(chalk.bold('Operations:'));
      for (const op of cluster.ops.slice(0, 20)) {
        console.log(
          `  ${formatOpKind(op.kind)} ${chalk.dim(op.hash.slice(0, 12))} ${op.vcs?.filePath ?? ''}`,
        );
      }
      if (cluster.ops.length > 20) {
        console.log(chalk.dim(`  ... +${cluster.ops.length - 20} more`));
      }
      return;
    }

    if (action === 'revive') {
      if (!id) {
        console.error(chalk.red('Usage: trellis garden revive <cluster-id>'));
        process.exit(1);
      }
      const ops = garden.revive(id);
      if (!ops) {
        console.error(chalk.red(`Cluster not found: ${id}`));
        process.exit(1);
      }
      console.log(chalk.green(`\u2713 Cluster revived: ${id}`));
      console.log(`  ${chalk.dim('Ops to replay:')} ${ops.length}`);
      console.log(
        `  ${chalk.dim('Files:')} ${[...new Set(ops.filter((o) => o.vcs?.filePath).map((o) => o.vcs!.filePath!))].join(', ')}`,
      );
      return;
    }

    if (action === 'search') {
      const results = garden.search({
        file: opts.file,
        keyword: opts.keyword,
        status: opts.status as any,
        limit: opts.limit,
      });

      if (results.length === 0) {
        console.log(chalk.dim('No matching clusters found.'));
        return;
      }

      console.log(chalk.bold(`Search results (${results.length})\n`));
      for (const c of results) {
        printClusterSummary(c);
      }
      return;
    }

    // List (default)
    const clusters = garden.search({
      file: opts.file,
      keyword: opts.keyword,
      status: opts.status as any,
      limit: opts.limit,
    });

    if (clusters.length === 0) {
      if (opts.json) {
        console.log(JSON.stringify({ clusters: [] }, null, 2));
      } else {
        console.log(chalk.dim('No idea clusters found. The garden is empty.'));
      }
      return;
    }

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            clusters: clusters.map((c) => ({
              id: c.id,
              status: c.status,
              detectedBy: c.detectedBy,
              createdAt: c.createdAt ?? null,
              abandonedAt: c.abandonedAt ?? null,
              ops: c.ops.length,
              affectedFiles: c.affectedFiles,
              estimatedIntent: c.estimatedIntent ?? null,
            })),
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(chalk.bold(`Idea Garden (${clusters.length} clusters)\n`));
    for (const c of clusters) {
      printClusterSummary(c);
    }
  });

function formatClusterStatus(status: string): string {
  switch (status) {
    case 'abandoned':
      return chalk.yellow('abandoned');
    case 'draft':
      return chalk.blue('draft');
    case 'revived':
      return chalk.green('revived');
    default:
      return chalk.dim(status);
  }
}

function printClusterSummary(c: {
  id: string;
  status: string;
  detectedBy: string;
  ops: any[];
  affectedFiles: string[];
  createdAt: string;
  abandonedAt: string;
}): void {
  console.log(
    `  ${chalk.cyan('\u2740')} ${chalk.bold(c.id)}  ${formatClusterStatus(c.status)}  ${chalk.dim(c.detectedBy)}`,
  );
  console.log(
    `    ${chalk.dim('Ops:')} ${c.ops.length}  ${chalk.dim('Files:')} ${c.affectedFiles.slice(0, 3).join(', ')}${c.affectedFiles.length > 3 ? ` +${c.affectedFiles.length - 3}` : ''}`,
  );
  console.log(
    `    ${chalk.dim('Created:')} ${formatRelativeTime(c.createdAt)}  ${chalk.dim('Abandoned:')} ${formatRelativeTime(c.abandonedAt)}`,
  );
  console.log();
}

// ---------------------------------------------------------------------------
// trellis issue
// ---------------------------------------------------------------------------

const formatPriority = (p: string | undefined) => fmtPriority(p, chalk);
const formatCriterionStatus = (status: string | undefined) =>
  fmtCriterionStatus(status, chalk);

const issueCmd = program
  .command('issue')
  .description('Manage issues (task tracking)');

issueCmd
  .command('create')
  .description('Create a new issue')
  .requiredOption('-t, --title <title>', 'Issue title')
  .option(
    '--type <type>',
    'Kind of issue: issue (default), epic, spike, msg',
    'issue',
  )
  .option(
    '-P, --priority <priority>',
    'Priority: critical, high, medium, low',
    'medium',
  )
  .option('-l, --labels <labels>', 'Comma-separated labels')
  .option('--assignee <agentId>', 'Agent to assign')
  .option('--parent <id>', 'Parent issue ID (for sub-tasks)')
  .option('-d, --desc <description>', 'Short description')
  .option('--description <description>', 'Alias for --desc')
  .option(
    '-S, --status <status>',
    'Initial status: backlog (default) or queue',
    'backlog',
  )
  .option(
    '--ac <criteria...>',
    'Acceptance criteria. "test:<cmd>" right after a description sets that criterion\'s test command; on its own it adds a test-only criterion',
  )
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts) => {
    const titleCheck = validateIssueCreateTitle(opts.title);
    if (!titleCheck.ok) {
      console.error(chalk.red(titleCheck.message));
      process.exit(1);
    }

    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const labels = opts.labels
      ? opts.labels.split(',').map((l: string) => l.trim())
      : undefined;

    let criteria: AcceptanceCriterionArg[] | undefined;
    try {
      criteria = opts.ac ? parseAcceptanceCriteriaArgs(opts.ac) : undefined;
    } catch (err) {
      console.error(chalk.red((err as Error).message));
      process.exit(1);
    }

    const op = await engine.createIssue(opts.title, {
      issueType: opts.type,
      priority: opts.priority,
      labels,
      assignee: opts.assignee,
      parentId: opts.parent,
      description: opts.desc ?? opts.description,
      status: opts.status,
      criteria,
    });

    const issueId = op.vcs?.issueId;
    console.log(chalk.green(`✓ Issue created: ${chalk.bold(issueId)}`));
    console.log(`  ${chalk.dim('Title:')}    ${opts.title}`);
    console.log(`  ${chalk.dim('Priority:')} ${formatPriority(opts.priority)}`);
    if (labels) {
      console.log(`  ${chalk.dim('Labels:')}   ${labels.join(', ')}`);
    }
    if (opts.parent) {
      console.log(`  ${chalk.dim('Parent:')}   ${opts.parent}`);
    }
    if (criteria) {
      console.log(
        `  ${chalk.dim('Criteria:')} ${criteria.length} acceptance criteria`,
      );
    }
  });

issueCmd
  .command('list')
  .description('List issues')
  .option('--type <type>', 'Filter by kind: epic, issue, spike, msg')
  .option(
    '--status <status>',
    'Filter by status: backlog, queue, in_progress, paused, closed',
  )
  .option('--label <label>', 'Filter by label')
  .option('--assignee <agentId>', 'Filter by assignee')
  .option('--parent <id>', 'Filter by parent issue')
  .option('--remote <remote>', 'Filter by remote workspace')
  .option('--all', 'Include issues from all remotes')
  .option('--view <view>', 'View: list, table, kanban', 'list')
  .option(
    '--sort <sort>',
    'Sort by: priority, created, started, progress, blocked',
  )
  .option('--group-by <group>', 'Group by: status, priority, label, assignee')
  .option('--json', 'Emit machine-readable JSON (no color)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts) => {
    await listIssuesAction(opts);
  });

async function listIssuesAction(opts: any): Promise<void> {
  const rootPath = resolveRepoRoot(opts.path);

  const engine = new TrellisVcsEngine({ rootPath, provenance: PROVENANCE.cli });
  engine.open();

  let issues = engine.listIssues({
    issueType: opts.type,
    status: opts.status,
    label: opts.label,
    assignee: opts.assignee,
    parentId: opts.parent,
  });

  // Handle remote filtering
  if (opts.remote || opts.all) {
    const { RemoteManager } = await import('../federation/remote-manager.js');
    const remoteManager = new RemoteManager(join(rootPath, '.trellis'));

    if (opts.all) {
      // Get all remotes and filter issues from them
      const remotes = remoteManager.listRemotes();
      const remoteIssues = issues.filter((issue) =>
        remotes.some((remote) => issue.id.startsWith(`${remote.name}:`)),
      );

      if (opts.remote) {
        // Filter by specific remote when --all is also used
        issues = remoteIssues.filter((issue) =>
          issue.id.startsWith(`${opts.remote}:`),
        );
      } else {
        issues = remoteIssues;
      }
    } else if (opts.remote) {
      // Filter by specific remote only
      issues = issues.filter((issue) => issue.id.startsWith(`${opts.remote}:`));
    }
  }

  // Agent contract: stable, color-free JSON regardless of --view.
  const lines = formatIssueList(issues, {
    view: opts.view,
    sort: opts.sort,
    groupBy: opts.groupBy,
    json: opts.json,
    style: chalk,
  });
  console.log(lines.join('\n'));
}

// Bare `trellis issue` defaults to listing (agent DX parity with other entities).
issueCmd.action(async (opts) => {
  await listIssuesAction({ ...opts, path: opts.path ?? '.' });
});

issueCmd
  .command('show')
  .description('Show issue details')
  .argument('<id>', 'Issue ID (e.g. TRL-1)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const issue = engine.getIssue(id);
    if (!issue) {
      throw new Error(`Issue not found: ${id}`);
    }

    console.log(formatIssue(issue, { style: chalk }).join('\n'));

    // Writes that file order hides (ADR 0071 decision 5): concurrent writes the
    // causal fold resolved against. Read-only; nothing here changes state.
    const conflicts = entityConflicts(engine.getOps(), `issue:${issue.id}`);
    if (conflicts.length) {
      const clip = (v: unknown) => {
        const t = String(v).replace(/\s+/g, ' ');
        return t.length > 60 ? `${t.slice(0, 57)}...` : t;
      };
      console.log(chalk.yellow(`\n  Concurrent writes (${conflicts.length}, ADR 0071):`));
      const width = Math.max(...conflicts.map((c) => c.a.length));
      for (const c of conflicts) {
        const shown = (issue as any)[c.a];
        const differs = shown !== undefined && c.value !== undefined && String(shown) !== String(c.value);
        console.log(
          `    ${chalk.bold(c.a.padEnd(width))} ${c.value === undefined ? chalk.dim('(none)') : clip(c.value)}` +
            (differs ? chalk.red(`  [file order shows ${clip(shown)}]`) : ''),
        );
        for (const l of c.losers) {
          const what = l.assert ? clip(l.value) : `retract ${clip(l.value)}`;
          const when = l.timestamp ? l.timestamp.replace('T', ' ').slice(0, 16) : '';
          console.log(
            chalk.dim(`      over ${what}  (${[l.agentId, when, l.op.slice(11, 19)].filter(Boolean).join(', ')})`),
          );
        }
      }
    }

    if (!issueDocExists(rootPath, issue.id)) {
      console.log(
        chalk.dim(
          `\n  ${chalk.dim('Doc:')}        none — optional: trellis issue doc ${issue.id}`,
        ),
      );
    }
  });

issueCmd
  .command('doc')
  .description(
    'Scaffold a long-form markdown doc (docs/issues/<id>/summary.md) for an issue',
  )
  .argument('<id>', 'Issue ID (e.g. TRL-1)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const issue = engine.getIssue(id);
    if (!issue) {
      throw new Error(`Issue not found: ${id}`);
    }

    const docPath = scaffoldIssueDoc(rootPath, issue);
    console.log(
      chalk.green(
        `✓ Issue doc created: ${chalk.bold(relative(rootPath, docPath))}`,
      ),
    );
    console.log(
      chalk.dim(
        `  Edit it for long-form context; images live beside it (e.g. docs/issues/${issue.id}/diagram.png) and show via [[issue:${issue.id}]].`,
      ),
    );
  });

issueCmd
  .command('start')
  .description(
    'Start working on an issue (creates+enters lane by default; optional branch)',
  )
  .argument('<id>', 'Issue ID')
  .option('--no-lane', 'Skip auto-create/enter agent lane')
  .option(
    '--no-branch',
    'Skip branch creation — take the lane only (for repos that stay on one branch)',
  )
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    await engine.startIssue(id, {
      lane: !opts.noLane,
      branch: !opts.noBranch,
      sessionId: process.env.TRELLIS_SESSION_ID?.trim() || undefined,
    });
    const issue = engine.getIssue(id);
    console.log(chalk.green(`✓ Started issue ${chalk.bold(id)}`));
    if (issue?.branchName) {
      console.log(`  ${chalk.dim('Branch:')}   ${issue.branchName}`);
    }
    if (issue?.assignee) {
      console.log(`  ${chalk.dim('Assignee:')} ${issue.assignee}`);
    }
    const laneId = engine.getActiveLaneId();
    if (laneId) {
      console.log(`  ${chalk.dim('Lane:')}     ${laneId}`);
      console.log(chalk.dim(`  export TRELLIS_LANE_ID=${laneId}`));
    }

    // Ambient presence: starting work makes this session visible to others.
    try {
      writeHeartbeat(rootPath, gatherPresence(rootPath));
    } catch {
      /* presence is best-effort; never block the start */
    }
  });

issueCmd
  .command('pause')
  .description('Pause an in-progress issue (switches to default branch)')
  .argument('<id>', 'Issue ID')
  .requiredOption(
    '-n, --note <note>',
    'Why paused and what must happen before resuming',
  )
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    await engine.pauseIssue(id, opts.note);
    console.log(chalk.yellow(`⏸ Paused issue ${chalk.bold(id)}`));
    console.log(`  ${chalk.dim('Note:')} ${opts.note}`);
    console.log(`  ${chalk.dim('Switched to:')} ${engine.getCurrentBranch()}`);
  });

issueCmd
  .command('resume')
  .description('Resume a paused issue (switches to issue branch and lane)')
  .argument('<id>', 'Issue ID')
  .option('--no-lane', 'Do not re-enter linked agent lane')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    await engine.resumeIssue(id, { lane: !opts.noLane });
    const issue = engine.getIssue(id);
    console.log(chalk.green(`▶ Resumed issue ${chalk.bold(id)}`));
    if (issue?.branchName) {
      console.log(`  ${chalk.dim('Branch:')} ${issue.branchName}`);
    }
    const laneId = engine.getActiveLaneId();
    if (laneId) {
      console.log(`  ${chalk.dim('Lane:')}   ${laneId}`);
    }
  });

issueCmd
  .command('triage')
  .description('Move a backlog issue to queue (ready to start)')
  .argument('<id>', 'Issue ID')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    await engine.triageIssue(id);
    console.log(chalk.green(`✓ Triaged ${chalk.bold(id)} → queue`));
  });

issueCmd
  .command('update')
  .description('Update issue metadata')
  .argument('<id>', 'Issue ID')
  .option('--title <title>', 'New title')
  .option('--type <type>', 'Re-kind: epic, issue, spike, msg')
  .option('-d, --desc <description>', 'Short description')
  .option('--description <description>', 'Alias for --desc')
  .option(
    '--status <status>',
    'New status: backlog, queue, in_progress, paused, closed',
  )
  .option('-P, --priority <priority>', 'Priority: critical, high, medium, low')
  .option('-l, --labels <labels>', 'Comma-separated labels')
  .option('--assignee <agentId>', 'Agent to assign')
  .option('--parent <id>', 'Parent issue ID (re-parent sub-task)')
  .option('--clear-parent', 'Remove parent link')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const updates: Record<string, any> = {};
    if (opts.title !== undefined) updates.title = opts.title;
    if (opts.type !== undefined) updates.issueType = opts.type;
    const desc = opts.desc ?? opts.description;
    if (desc !== undefined) updates.description = desc;
    if (opts.status !== undefined) updates.status = opts.status;
    if (opts.priority !== undefined) updates.priority = opts.priority;
    if (opts.labels !== undefined) {
      updates.labels = opts.labels.split(',').map((l: string) => l.trim());
    }
    if (opts.assignee !== undefined) updates.assignee = opts.assignee;
    if (opts.clearParent) {
      updates.parentId = null;
    } else if (opts.parent !== undefined) {
      updates.parentId = opts.parent;
    }

    if (Object.keys(updates).length === 0) {
      throw new Error(
        'No updates specified. Pass at least one of --title, --type, --desc, --status, -P, -l, --assignee, --parent, --clear-parent.',
      );
    }

    await engine.updateIssue(id, updates);
    console.log(chalk.green(`✓ Updated ${chalk.bold(id)}`));
  });

issueCmd
  .command('describe')
  .description('Set an issue description')
  .argument('<id>', 'Issue ID')
  .argument('<description>', 'Short description text')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, description, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    await engine.updateIssue(id, { description });
    console.log(chalk.green(`✓ Description set for ${chalk.bold(id)}`));
  });

issueCmd
  .command('assign')
  .description('Assign an issue to an agent')
  .argument('<id>', 'Issue ID')
  .requiredOption('--to <agentId>', 'Agent ID to assign')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    await engine.assignIssue(id, opts.to);
    console.log(chalk.green(`✓ Assigned ${chalk.bold(id)} → ${opts.to}`));
  });

issueCmd
  .command('ac')
  .description('Add acceptance criterion to an issue')
  .argument('<id>', 'Issue ID')
  .argument('<description>', 'Criterion description')
  .option('--test <command>', 'Shell command to validate (exit 0 = pass)')
  .option('--suite <id>', 'Test suite id from .trellis/tests.json')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, description, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    await engine.addCriterion(id, description, {
      command: opts.test,
      suite: opts.suite,
    });
    const cmdNote = opts.test
      ? chalk.dim(` (test: ${opts.test})`)
      : opts.suite
        ? chalk.dim(` (suite: ${opts.suite})`)
        : '';
    console.log(
      chalk.green(
        `✓ Added criterion to ${chalk.bold(id)}: ${description}${cmdNote}`,
      ),
    );
  });

issueCmd
  .command('ac-rm')
  .description('Remove an acceptance criterion from an issue')
  .argument('<id>', 'Issue ID')
  .argument('<index>', 'Criterion number (1-based)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, index, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    await engine.removeCriterion(id, parseInt(index, 10));
    console.log(
      chalk.green(`✓ Criterion #${index} removed from ${chalk.bold(id)}`),
    );
  });

issueCmd
  .command('ac-pass')
  .description('Manually mark an acceptance criterion as passed')
  .argument('<id>', 'Issue ID')
  .argument('<index>', 'Criterion number (1-based)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, index, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    await engine.setCriterionStatus(id, parseInt(index, 10), 'passed');
    console.log(
      chalk.green(
        `✓ Criterion #${index} on ${chalk.bold(id)} marked as passed`,
      ),
    );
  });

issueCmd
  .command('ac-fail')
  .description('Manually mark an acceptance criterion as failed')
  .argument('<id>', 'Issue ID')
  .argument('<index>', 'Criterion number (1-based)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, index, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    await engine.setCriterionStatus(id, parseInt(index, 10), 'failed');
    console.log(
      chalk.red(`✗ Criterion #${index} on ${chalk.bold(id)} marked as failed`),
    );
  });

issueCmd
  .command('check')
  .description('Run acceptance criteria for an issue')
  .argument('<id>', 'Issue ID')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    console.log(chalk.bold(`Running criteria for ${id}...\n`));
    const results = await engine.runCriteria(id);

    if (results.length === 0) {
      console.log(chalk.dim('No acceptance criteria defined.'));
      return;
    }

    for (const r of results) {
      const desc = r.description ?? r.id;
      const statusStr =
        r.status === 'passed'
          ? chalk.green('✓ PASSED')
          : r.status === 'failed'
            ? chalk.red('✗ FAILED')
            : chalk.dim('○ SKIPPED');
      console.log(`  ${statusStr}  ${desc}`);
      if (r.command) {
        console.log(`    ${chalk.dim('$')} ${r.command}`);
      }
      if (r.output && r.status === 'failed') {
        const lines = r.output.split('\n').slice(0, 5);
        for (const line of lines) {
          console.log(`    ${chalk.dim(line)}`);
        }
      }
    }

    const passed = results.filter((r) => r.status === 'passed').length;
    const total = results.length;
    console.log();
    if (passed === total) {
      console.log(
        chalk.green(
          `All ${total} criteria passed. Close with: trellis issue close ${id} --confirm`,
        ),
      );
    } else {
      console.log(chalk.yellow(`${passed}/${total} criteria passing.`));
    }
  });

issueCmd
  .command('close')
  .description(
    'Close an issue (criteria + --confirm; auto-promotes linked lane ops — promote boundary == issue boundary)',
  )
  .argument('<id>', 'Issue ID')
  .option('--confirm', 'Confirm closure after criteria pass')
  .option(
    '--push',
    'Push git main after close (requires git.sync or prior promote sync)',
  )
  .option(
    '--no-promote',
    'Refuse close if the issue lane still has unpromoted ops (require explicit trellis lane promote first)',
  )
  .option(
    '--require-test',
    'Run promote.require test suites during auto-promote',
  )
  .option(
    '--force',
    'Close even when cadence is due (unreconciled drift)',
  )
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const cadence = computeCadence(engine);
    if (cadence.due && !opts.force) {
      console.error(chalk.yellow('Cadence is due — reconcile before closing:'));
      for (const s of cadence.signals) {
        console.error(`  ${chalk.yellow('•')} ${s.message}`);
      }
      console.error(chalk.dim('  Close anyway with --force.'));
      process.exit(1);
    }

    const lane = engine.findLaneForIssue(id);
    if (
      opts.confirm &&
      lane &&
      lane.status === 'active' &&
      engine.getLaneOpCount(lane.id) > 0 &&
      !opts.noPromote
    ) {
      console.log(chalk.dim(`Auto-promoting lane ${lane.id} before close…`));
    }

    try {
      const result = await engine.closeIssue(id, {
        confirm: opts.confirm,
        push: opts.push,
        noPromote: opts.noPromote,
        requireTest: opts.requireTest,
      });

      if (!result.op) {
        // Criteria passed but no --confirm
        console.log(chalk.bold(`Criteria status for ${id}:\n`));
        for (const r of result.criteriaResults) {
          console.log(
            `  ${formatCriterionStatus(r.status)}  ${r.description ?? r.id}`,
          );
        }
        console.log();
        console.log(
          chalk.yellow(
            `All criteria pass. Re-run with --confirm to close: trellis issue close ${id} --confirm`,
          ),
        );
        return;
      }

      console.log(chalk.green(`✓ Issue ${chalk.bold(id)} closed`));
      if (!issueDocExists(rootPath, id)) {
        console.log(
          chalk.dim(
            `  ${chalk.dim('Doc:')}         none — optional: trellis issue doc ${id}`,
          ),
        );
      }
      if (result.promoteResult?.promoted) {
        console.log(
          chalk.dim(
            `  Promoted lane before close (${result.promoteResult.integrationOpsAppended ?? 0} integration ops)`,
          ),
        );
      }
      if (result.gitSync?.committed) {
        console.log(
          chalk.dim(
            `  Git commit ${result.gitSync.commitHash?.slice(0, 12) ?? ''}`,
          ),
        );
      }
      if (result.gitSync?.pushed) {
        console.log(chalk.dim('  Pushed to remote'));
      }
    } catch (err: any) {
      console.error(chalk.red(err.message));
      process.exit(1);
    }
  });

issueCmd
  .command('reopen')
  .description('Reopen a closed issue')
  .argument('<id>', 'Issue ID')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    await engine.reopenIssue(id);
    console.log(chalk.green(`✓ Issue ${chalk.bold(id)} reopened`));
  });

issueCmd
  .command('block')
  .description('Mark an issue as blocked by another issue')
  .argument('<id>', 'Issue ID to block')
  .argument('<blockedBy>', 'Issue ID that blocks it')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, blockedBy, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    await engine.blockIssue(id, blockedBy);
    console.log(
      chalk.yellow(
        `🔒 ${chalk.bold(id)} is now blocked by ${chalk.bold(blockedBy)}`,
      ),
    );
  });

issueCmd
  .command('unblock')
  .description('Remove a blocking relationship')
  .argument('<id>', 'Blocked issue ID')
  .argument('<blockedBy>', 'Blocking issue ID to remove')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id, blockedBy, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    await engine.unblockIssue(id, blockedBy);
    console.log(
      chalk.green(
        `🔓 ${chalk.bold(id)} is no longer blocked by ${chalk.bold(blockedBy)}`,
      ),
    );
  });

issueCmd
  .command('active')
  .description('Show all active (in-progress) issues')
  .option('-p, --path <path>', 'Repository path', '.')
  .action((opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const active = engine.getActiveIssues();
    if (active.length === 0) {
      console.log(chalk.dim('No active issues.'));
      return;
    }

    console.log(chalk.bold(`Active Issues (${active.length})\n`));
    for (const issue of active) {
      const branch = issue.branchName
        ? chalk.dim(` on ${issue.branchName}`)
        : '';
      const assignee = issue.assignee ? chalk.dim(` → ${issue.assignee}`) : '';
      console.log(
        `  ${formatPriority(issue.priority)} ${chalk.bold(issue.id)} ${issue.title ?? ''}${branch}${assignee}`,
      );
    }
  });

issueCmd
  .command('readiness')
  .description(
    'Check if all issues are complete (no queue, paused, or in-progress)',
  )
  .option('-p, --path <path>', 'Repository path', '.')
  .action((opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const result = engine.checkCompletionReadiness();
    console.log(result.summary);

    if (!result.ready) {
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// trellis decision
// ---------------------------------------------------------------------------

const decisionCmd = program
  .command('decision')
  .description('Manage decision traces');

decisionCmd
  .command('list')
  .description('List decision traces')
  .option('-p, --path <path>', 'Repository path', '.')
  .option(
    '-t, --tool <pattern>',
    'Filter by tool name pattern (e.g. "trellis_issue_*")',
  )
  .option('-e, --entity <id>', 'Filter by related entity ID')
  .option('-n, --limit <n>', 'Max results', '20')
  .option('--json', 'Emit machine-readable JSON (no color)')
  .action((opts) => {
    listDecisionsAction(opts);
  });

function listDecisionsAction(opts: any): void {
  const rootPath = resolveRepoRoot(opts.path);

  const engine = new TrellisVcsEngine({ rootPath, provenance: PROVENANCE.cli });
  engine.open();

  const decisions = engine.queryDecisions({
    toolPattern: opts.tool,
    entityId: opts.entity,
    limit: parseInt(opts.limit, 10),
  });

  if (decisions.length === 0) {
    if (opts.json) {
      console.log(JSON.stringify({ decisions: [] }, null, 2));
    } else {
      console.log(chalk.dim('No decision traces found.'));
    }
    return;
  }

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          decisions: decisions.map((d) => ({
            id: d.id,
            toolName: d.toolName,
            createdAt: d.createdAt ?? null,
            createdBy: d.createdBy ?? null,
            rationale: d.rationale ?? null,
            relatedEntities: d.relatedEntities ?? [],
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  for (const d of decisions) {
    const ts = d.createdAt ? chalk.dim(d.createdAt) : '';
    console.log(`${chalk.cyan(d.id)}  ${chalk.white(d.toolName)}  ${ts}`);
    if (d.rationale) {
      console.log(`  ${chalk.dim('→')} ${d.rationale}`);
    }
  }
}

function formatGap(ms: number | null): string {
  if (ms === null) return '–';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

function shorten(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** `–` when no TRL-74 outcome facts exist (pre-TRL-74 traces are all unknownOutcome). */
function formatOkRate(ok: number, error: number): string {
  const total = ok + error;
  return total === 0 ? '–' : `${Math.round((ok / total) * 100)}%`;
}

function printGroupTable(title: string, header: string[], rows: string[][]): void {
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => row[i].length)),
  );
  const line = (cells: string[]) =>
    cells.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd();
  console.log('');
  console.log(chalk.bold(title));
  console.log(chalk.dim(line(header)));
  console.log(chalk.dim(widths.map((width) => '─'.repeat(width)).join('  ')));
  for (const row of rows.slice(0, 10)) console.log(line(row));
  if (rows.length > 10) {
    console.log(chalk.dim(`… +${rows.length - 10} more`));
  }
}

decisionCmd
  .command('stats')
  .description('Aggregate decision traces: tools, sessions, gaps, repeats')
  .option('-p, --path <path>', 'Repository path', '.')
  .option('--since <when>', 'Only decisions at/after this time (ISO or 7d/36h)')
  .option('--until <when>', 'Only decisions at/before this time (ISO or 7d/36h)')
  .option('-t, --tool <pattern>', 'Filter by tool name pattern')
  .option('-n, --limit <n>', 'Max newest decisions to consider', '5000')
  .option('--by <group>', 'Render one table: tool, session, or day')
  .option('--json', 'Emit machine-readable JSON (no color)')
  .action((opts) => {
    decisionStatsAction(opts);
  });

function decisionStatsAction(opts: any): void {
  const by = typeof opts.by === 'string' ? opts.by : undefined;
  if (by && !['tool', 'session', 'day'].includes(by)) {
    console.error(chalk.red(`invalid --by "${by}" (use tool, session, or day)`));
    process.exit(2);
  }

  const limit = Number(opts.limit);
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    console.error(chalk.red(`invalid --limit "${opts.limit}" (use a positive integer)`));
    process.exit(2);
  }

  let since: string | undefined;
  let until: string | undefined;
  try {
    since = opts.since ? parseTimeArg(opts.since) : undefined;
    until = opts.until ? parseTimeArg(opts.until) : undefined;
  } catch (err) {
    console.error(chalk.red((err as Error).message));
    process.exit(2);
  }

  const rootPath = resolveRepoRoot(opts.path);
  const engine = new TrellisVcsEngine({ rootPath, provenance: PROVENANCE.cli });
  engine.open();

  const decisions = engine.queryDecisions({
    toolPattern: opts.tool,
    since,
    until,
    limit,
    includeRelated: false,
  });
  const report = summarizeDecisions(decisions, {
    since: since ?? null,
    until: until ?? null,
    limit,
  });

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const totals = report.totals;
  if (totals.decisions === 0) {
    console.log(chalk.dim('no decision traces found'));
    return;
  }

  const span =
    totals.firstAt && totals.lastAt
      ? `${totals.firstAt.slice(0, 10)} → ${totals.lastAt.slice(0, 10)}`
      : 'no timestamps';
  console.log(
    chalk.bold('Decision traces') +
      chalk.dim(
        ` · ${totals.decisions} total · ${totals.sessions} session(s) · ${totals.tools} tool(s) · ${span}` +
          ` · ok ${formatOkRate(totals.ok, totals.error)}`,
      ),
  );

  if (!by || by === 'tool') {
    printGroupTable(
      'By tool',
      ['tool', 'calls', 'sessions', 'med gap', 'p90 gap', 'ok%', 'p90 dur', 'repeats', 'err', 'empty'],
      report.byTool.map((group) => [
        group.name,
        String(group.decisions),
        group.sessions === null ? '–' : String(group.sessions),
        formatGap(group.medianGapMs),
        formatGap(group.p90GapMs),
        formatOkRate(group.ok, group.error),
        formatGap(group.p90DurationMs),
        String(group.repeatedRuns),
        String(group.class.error),
        String(group.class.empty),
      ]),
    );
  }

  if (!by || by === 'session') {
    printGroupTable(
      'By session',
      ['session', 'calls', 'tools', 'span', 'med gap', 'ok%', 'p90 dur', 'repeats'],
      report.bySession.map((group) => [
        shorten(group.name, 24),
        String(group.decisions),
        group.tools === null ? '–' : String(group.tools),
        formatGap(group.spanMs),
        formatGap(group.medianGapMs),
        formatOkRate(group.ok, group.error),
        formatGap(group.p90DurationMs),
        String(group.repeatedRuns),
      ]),
    );
  }

  if (!by || by === 'day') {
    printGroupTable(
      'By day',
      ['day', 'calls', 'tools', 'sessions', 'ok%', 'err', 'empty'],
      report.byDay.map((group) => [
        group.name,
        String(group.decisions),
        group.tools === null ? '–' : String(group.tools),
        group.sessions === null ? '–' : String(group.sessions),
        formatOkRate(group.ok, group.error),
        String(group.class.error),
        String(group.class.empty),
      ]),
    );
  }
}

// Bare `trellis decision` defaults to listing (agent DX parity with other entities).
decisionCmd.action((opts) => {
  listDecisionsAction({ ...opts, path: opts.path ?? '.' });
});

decisionCmd
  .command('show')
  .description('Show full details of a decision trace')
  .argument('<id>', 'Decision ID (e.g. DEC-1)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action((id, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const d = engine.getDecision(id);
    if (!d) {
      console.error(chalk.red(`Decision ${id} not found.`));
      process.exit(1);
    }

    console.log(`${chalk.bold('ID:')}         ${d.id}`);
    console.log(`${chalk.bold('Tool:')}       ${d.toolName}`);
    console.log(`${chalk.bold('Created:')}    ${d.createdAt ?? 'unknown'}`);
    console.log(`${chalk.bold('Agent:')}      ${d.createdBy ?? 'unknown'}`);
    if (d.context) console.log(`${chalk.bold('Context:')}    ${d.context}`);
    if (d.rationale) console.log(`${chalk.bold('Rationale:')}  ${d.rationale}`);
    if (d.alternatives && d.alternatives.length > 0) {
      console.log(
        `${chalk.bold('Alternatives:')} ${d.alternatives.join(', ')}`,
      );
    }
    if (d.outputSummary) {
      console.log(`${chalk.bold('Output:')}    ${d.outputSummary}`);
    }
    if (d.relatedEntities.length > 0) {
      console.log(
        `${chalk.bold('Related:')}   ${d.relatedEntities.join(', ')}`,
      );
    }
  });

decisionCmd
  .command('chain')
  .description('Trace all decisions that affected a given entity')
  .argument(
    '<entityId>',
    'Entity ID (e.g. "issue:TRL-5", "file:src/engine.ts")',
  )
  .option('-p, --path <path>', 'Repository path', '.')
  .action((entityId, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const chain = engine.getDecisionChain(entityId);
    if (chain.length === 0) {
      console.log(chalk.dim(`No decision traces found for ${entityId}.`));
      return;
    }

    console.log(
      chalk.bold(`Decision chain for ${entityId} (${chain.length} decisions):`),
    );
    for (const d of chain) {
      const ts = d.createdAt ? chalk.dim(d.createdAt) : '';
      console.log(`  ${chalk.cyan(d.id)}  ${chalk.white(d.toolName)}  ${ts}`);
      if (d.rationale) {
        console.log(`    ${chalk.dim('→')} ${d.rationale}`);
      }
    }
  });

// ---------------------------------------------------------------------------
// trellis identity
// ---------------------------------------------------------------------------

program
  .command('identity')
  .description('Manage local identity (Ed25519 key pair)')
  .argument('[action]', '"init", "show", "export", or "import" (default: show)')
  .option('-p, --path <path>', 'Repository path', '.')
  .option('--name <name>', 'Display name for new identity')
  .option('--email <email>', 'Email for new identity')
  .option('--json <json>', 'Identity JSON for import')
  .option('--local', 'Write/read the legacy per-repo identity, not the person key')
  .option('--out <file>', 'export: write the identity (with private key) to an owner-only file instead of stdout')
  .action(async (action, opts) => {
    requireKnownAction(action, ['init', 'show', 'export', 'import']);

    const rootPath = resolve(opts.path);
    const trellisDir = join(rootPath, '.trellis');
    const usePerson = !opts.local;

    if (action === 'init') {
      const exists = usePerson
        ? hasPersonIdentity()
        : hasIdentity(trellisDir);
      if (exists) {
        console.error(
          chalk.yellow(
            `Identity already exists (${usePerson ? 'person scope ~/.trellis' : 'repo scope'}). Use \`trellis identity\` to view it.`,
          ),
        );
        process.exit(1);
      }

      const name = opts.name ?? 'Anonymous';
      const email = opts.email;

      const identity = createIdentity({ displayName: name, email });
      if (usePerson) savePersonIdentity(identity);
      else saveIdentity(trellisDir, identity);

      console.log(chalk.green('✓ Identity created'));
      console.log(
        `  ${chalk.dim('Scope:')}  ${usePerson ? 'person (~/.trellis/identity.json)' : 'repo (.trellis/identity.json)'}`,
      );
      console.log(`  ${chalk.dim('Name:')}  ${identity.displayName}`);
      if (identity.email) {
        console.log(`  ${chalk.dim('Email:')} ${identity.email}`);
      }
      console.log(`  ${chalk.dim('DID:')}   ${identity.did}`);
      console.log(`  ${chalk.dim('ID:')}    ${identity.entityId}`);
      return;
    }

    if (action === 'export') {
      const identity = usePerson
        ? loadPersonIdentity()
        : loadIdentity(trellisDir);
      if (!identity) {
        console.error(
          chalk.yellow(
            'No identity configured. Run `trellis identity init --name "Your Name"`.',
          ),
        );
        process.exit(1);
      }
      // Private key is included on purpose — export is the cross-VM path
      // (ADR 0032 §3): the same person key on every VM. Prefer --out: stdout
      // lands in scrollback, logs, and agent transcripts.
      if (opts.out) {
        writeSecretFile(resolve(opts.out), JSON.stringify(identity, null, 2));
        console.error(chalk.green(`✓ Identity written to ${opts.out} (mode 0600, contains the private key)`));
        return;
      }
      console.error(
        chalk.yellow(
          '! This output contains your private key. Prefer `--out <file>`; avoid pasting it into chats, issues, or agent sessions.',
        ),
      );
      console.log(JSON.stringify(identity, null, 2));
      return;
    }

    if (action === 'import') {
      const raw = opts.json ?? (await readStdin());
      let parsed: IdentityConfig;
      try {
        parsed = JSON.parse(raw) as IdentityConfig;
      } catch {
        console.error(chalk.red('Failed to parse identity JSON.'));
        process.exit(1);
      }
      if (!parsed.privateKey || !parsed.publicKey || !parsed.did) {
        console.error(
          chalk.red('Identity JSON must include publicKey, privateKey, and did.'),
        );
        process.exit(1);
      }
      if (usePerson) savePersonIdentity(parsed);
      else saveIdentity(trellisDir, parsed);
      console.log(chalk.green('✓ Identity imported'));
      console.log(`  ${chalk.dim('Scope:')}  ${usePerson ? 'person (~/.trellis/identity.json)' : 'repo (.trellis/identity.json)'}`);
      console.log(`  ${chalk.dim('DID:')}   ${parsed.did}`);
      return;
    }

    // Show (default)
    const identity = usePerson ? loadPersonIdentity() : loadIdentity(trellisDir);
    if (!identity) {
      console.log(
        chalk.dim(
          'No identity configured. Run `trellis identity init --name "Your Name"`.',
        ),
      );
      return;
    }

    const pub = toPublicIdentity(identity);
    console.log(chalk.bold('Identity\n'));
    console.log(
      `  ${chalk.dim('Scope:')}       ${usePerson ? 'person (~/.trellis/identity.json)' : 'repo (.trellis/identity.json)'}`,
    );
    console.log(`  ${chalk.dim('Name:')}       ${pub.displayName}`);
    if (pub.email) {
      console.log(`  ${chalk.dim('Email:')}      ${pub.email}`);
    }
    console.log(`  ${chalk.dim('DID:')}        ${pub.did}`);
    console.log(`  ${chalk.dim('Entity ID:')}  ${pub.entityId}`);
    console.log(`  ${chalk.dim('Public Key:')} ${pub.publicKey.slice(0, 32)}…`);
    console.log(`  ${chalk.dim('Created:')}    ${pub.createdAt}`);
  });

// ---------------------------------------------------------------------------
// trellis lexicon — declared vocabularies (ADR 0069)
// ---------------------------------------------------------------------------

const lexiconCmd = program
  .command('lexicon')
  .description('Lexicon bundles and the vocabularies they declare (ADR 0069)');

lexiconCmd
  .command('list')
  .description('List loaded lexicons, where each came from, and any that failed to load')
  .option('--json', 'Emit machine-readable JSON')
  .action((opts) => {
    const { lexicons, errors } = loadLexicons();
    if (opts.json) {
      console.log(JSON.stringify({
        searchDirs: lexiconSearchDirs(),
        lexicons: lexicons.map((l) => ({ id: l.manifest.id, version: l.manifest.version, source: l.source, extends: l.manifest.extends ?? {} })),
        errors,
      }));
      return;
    }
    console.log(chalk.dim(`Search: ${lexiconSearchDirs().join(', ')}`));
    for (const l of lexicons) {
      const name = l.manifest.version ? `${l.manifest.id}@${l.manifest.version}` : l.manifest.id;
      const targets = Object.keys(l.manifest.extends ?? {});
      console.log(`  ${chalk.bold(name)}  ${chalk.dim(l.source)}${targets.length ? `  extends ${targets.join(', ')}` : ''}`);
    }
    for (const e of errors) console.error(chalk.yellow(`  ⚠ ${e.source}: ${e.message}`));
    if (errors.length) process.exitCode = 1;
  });

lexiconCmd
  .command('values')
  .description('Declared values for a Type.field (e.g. Device.kind), with the lexicons that declare each')
  .argument('[target]', 'Type.field; omit to list every target')
  .option('--json', 'Emit machine-readable JSON')
  .action((target: string | undefined, opts) => {
    const { lexicons, errors } = loadLexicons();
    const targets = target ? [target] : vocabularyTargets(lexicons);
    const vocabs = targets.map((t) => vocabulary(t, lexicons));
    if (opts.json) {
      console.log(JSON.stringify(target ? { ...vocabs[0], errors } : { vocabularies: vocabs, errors }));
      return;
    }
    for (const v of vocabs) {
      console.log(chalk.bold(v.target));
      if (!v.values.length) console.log(chalk.dim('  (no lexicon declares values)'));
      for (const value of v.values) console.log(`  ${value}  ${chalk.dim(v.declaredBy[value].join(', '))}`);
    }
    for (const e of errors) console.error(chalk.yellow(`⚠ ${e.source}: ${e.message}`));
  });

// ---------------------------------------------------------------------------
// trellis pair
// ---------------------------------------------------------------------------

function relativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function stateColor(state: string, _label: string): string {
  switch (state) {
    case 'syncing':
      return chalk.cyan(state);
    case 'behind':
      return chalk.yellow(state);
    case 'diverged':
    case 'offline':
      return chalk.red(state);
    case 'revoked':
      return chalk.red(chalk.strikethrough(state));
    default:
      return chalk.green(state);
  }
}

program
  .command('pair')
  .description(
    'Device pairing under local Ed25519 identity (ADR 0020). Subcommands: start, join, approve, accept, provision, list, show, revoke',
  )
  .argument('<action>', 'start | join | approve | accept | provision | list | show | revoke')
  .argument(
    '[payload]',
    'Challenge / join / auth payload (or deviceId for revoke)',
  )
  .option('-p, --path <path>', 'Repository path', '.')
  .option('--label <label>', 'Device label (join)')
  .option('--kind <kind>', 'Device kind (join, provision): one a lexicon declares for Device.kind; see `trellis lexicon values Device.kind`')
  .option('--public-key <key>', 'Device public key, base64 SPKI DER Ed25519 (provision)')
  .option('--device-id <id>', 'Device id to assign, dev_… (provision; default random)')
  .option('--expires <iso>', 'Authorization expiry, ISO 8601 (provision)')
  .option('--json', 'Machine-readable output (provision)')
  .option('--transport <transport>', 'Device transport (join): ws, http, iroh')
  .option('--push <url>', 'Notify a peer via WS after revoke (device-revoked signal)')
  .option('--yes', 'Confirm approve after reviewing fingerprint')
  .option('--qr', 'Force terminal QR for OOB payloads (even when not a TTY)')
  .option('--no-qr', 'Skip terminal QR')
  .action(async (action, payload, opts) => {
    const rootPath = resolve(opts.path);
    const trellisDir = join(rootPath, '.trellis');
    const showQr =
      opts.noQr === true || opts.qr === false
        ? false
        : opts.qr === true || Boolean(process.stdout.isTTY);

    const printQr = (label: string, out: string) => {
      if (!showQr) return;
      console.log(`  ${chalk.dim(label)}`);
      const qr = renderPairingQr(out);
      console.log(qr);
      const width = qr.split('\n')[0]?.length ?? 0;
      if (width > 72) {
        console.log(
          chalk.dim(
            '  (QR is wide — zoom terminal out, or paste the payload below)',
          ),
        );
      }
    };

    try {
      if (action === 'start') {
        const { payload: out, shortCode, challenge } = pairStart(trellisDir);
        console.log(chalk.green('✓ Pairing challenge created'));
        console.log(
          `  ${chalk.dim('Expires:')}   ${new Date(challenge.exp * 1000).toISOString()}`,
        );
        console.log(
          `  ${chalk.dim('Short code:')} ${shortCode} ${chalk.dim('(display only — peer needs full payload)')}`,
        );
        printQr('Scan on joining device:', out);
        console.log(`  ${chalk.dim('Payload:')}`);
        console.log(out);
        return;
      }

      if (action === 'join') {
        if (!payload) {
          console.error(
            chalk.red('Usage: trellis pair join <challenge-payload>'),
          );
          process.exit(1);
        }
        const { payload: out, local } = pairJoin(trellisDir, payload, {
          deviceLabel: opts.label,
          kind: opts.kind,
          transport: opts.transport as any,
        });
        console.log(
          chalk.green('✓ Join response ready — send to approving device'),
        );
        console.log(`  ${chalk.dim('Device:')} ${local.deviceId}`);
        console.log(
          `  ${chalk.dim('Fingerprint:')} ${deviceFingerprint(local.publicKey)}`,
        );
        printQr('Scan on approving device:', out);
        console.log(`  ${chalk.dim('Payload:')}`);
        console.log(out);
        return;
      }

      if (action === 'approve') {
        if (!payload) {
          console.error(
            chalk.red('Usage: trellis pair approve <join-payload> --yes'),
          );
          process.exit(1);
        }
        if (!opts.yes) {
          try {
            const join = decodePayload<{ devicePublicKey: string }>(
              JOIN_PREFIX,
              payload,
            );
            console.log(
              chalk.yellow(
                `Fingerprint: ${deviceFingerprint(join.devicePublicKey)}`,
              ),
            );
            console.log(
              chalk.dim(
                'Re-run with --yes to authorize after verifying fingerprint.',
              ),
            );
          } catch (e) {
            console.error(chalk.red((e as Error).message));
          }
          process.exit(1);
        }
        const {
          payload: out,
          fingerprint,
          signed,
        } = pairApprove(trellisDir, payload, { yes: true });
        console.log(chalk.green('✓ Device authorized'));
        console.log(
          `  ${chalk.dim('Device ID:')} ${signed.authorization.deviceId}`,
        );
        console.log(`  ${chalk.dim('Fingerprint:')} ${fingerprint}`);
        printQr('Scan on joining device:', out);
        console.log(`  ${chalk.dim('Auth payload (send to joining device):')}`);
        console.log(out);
        return;
      }

      if (action === 'accept') {
        if (!payload) {
          console.error(chalk.red('Usage: trellis pair accept <auth-payload>'));
          process.exit(1);
        }
        const { local, authorization } = pairAccept(trellisDir, payload);
        console.log(
          chalk.green('✓ Pairing accepted — this device can sign as identity'),
        );
        console.log(
          `  ${chalk.dim('Identity:')} ${authorization.identityEntityId}`,
        );
        console.log(`  ${chalk.dim('Device:')}   ${local.deviceId}`);
        return;
      }

      if (action === 'list') {
        const devices = listDevices(trellisDir);
        if (!devices.length) {
          console.log(chalk.dim('No paired devices in local registry.'));
          return;
        }
        console.log(chalk.bold('Paired devices (person-scoped registry)\n'));
        for (const d of devices) {
          const kind = d.kind ?? 'cli';
          const transport = d.transport ?? '';
          const state = d.syncState ?? (d.revokedAt ? 'revoked' : 'idle');
          const seen = d.lastSeenAt
            ? relativeTime(d.lastSeenAt)
            : chalk.dim('never');
          console.log(
            `  ${d.deviceId}  ${chalk.dim(d.deviceLabel ?? '')} ${chalk.dim(kind)}${transport ? chalk.dim(`/${transport}`) : ''} ${stateColor(state, state)}  ${chalk.dim('seen ' + seen)}  fp=${deviceFingerprint(d.devicePublicKey)}`,
          );
        }
        return;
      }

      if (action === 'show') {
        if (!payload) {
          console.error(chalk.red('Usage: trellis pair show <deviceId>'));
          process.exit(1);
        }
        const devices = listDevices(trellisDir);
        const rec = devices.find((d) => d.deviceId === payload);
        if (!rec) {
          console.error(
            chalk.red(`Device not found in registry: ${payload}`),
          );
          process.exit(1);
        }
        console.log(chalk.bold('Device\n'));
        console.log(`  ${chalk.dim('ID:')}          ${rec.deviceId}`);
        console.log(
          `  ${chalk.dim('Label:')}       ${rec.deviceLabel ?? chalk.dim('-')}`,
        );
        console.log(
          `  ${chalk.dim('Kind:')}        ${rec.kind ?? 'cli'}`,
        );
        console.log(
          `  ${chalk.dim('Transport:')}   ${rec.transport ?? chalk.dim('-')}`,
        );
        console.log(`  ${chalk.dim('Authorized:')}  ${rec.authorizedAt}`);
        console.log(
          `  ${chalk.dim('Last seen:')}   ${rec.lastSeenAt ?? chalk.dim('never')}`,
        );
        console.log(
          `  ${chalk.dim('Sync state:')}  ${stateColor(rec.syncState ?? 'idle', rec.syncState ?? 'idle')}`,
        );
        console.log(
          `  ${chalk.dim('Last sync op:')} ${rec.lastSyncOpHash ?? chalk.dim('-')}`,
        );
        console.log(
          `  ${chalk.dim('Revoked:')}     ${rec.revokedAt ?? chalk.dim('no')}`,
        );
        console.log(
          `  ${chalk.dim('Fingerprint:')} ${deviceFingerprint(rec.devicePublicKey)}`,
        );
        return;
      }

      if (action === 'provision') {
        // Register a device key generated on the device itself (e.g. a sandbox
        // VM) and emit a root-signed authorization. No QR handshake: the
        // caller already holds this identity and trusts the device channel.
        if (!opts.publicKey) {
          console.error(
            chalk.red(
              'Usage: trellis pair provision --public-key <base64-spki> [--label L] [--kind sandbox] [--device-id dev_…] [--expires ISO] [--json]',
            ),
          );
          process.exit(1);
        }
        try {
          assertDeviceKind(opts.kind);
        } catch (err) {
          console.error(chalk.red(err instanceof Error ? err.message : String(err)));
          process.exit(1);
        }
        try {
          const { signed, record, fingerprint } = provisionDevice(trellisDir, {
            devicePublicKey: opts.publicKey,
            deviceId: opts.deviceId,
            deviceLabel: opts.label,
            kind: opts.kind,
            transport: opts.transport as any,
            expiresAt: opts.expires,
          });
          if (opts.json) {
            console.log(JSON.stringify({ signed, record, fingerprint }));
          } else {
            console.log(chalk.green(`✓ Provisioned ${record.deviceId}`));
            console.log(`  ${chalk.dim('Label:')}       ${record.deviceLabel ?? chalk.dim('-')}`);
            console.log(`  ${chalk.dim('Kind:')}        ${record.kind ?? 'cli'}`);
            console.log(`  ${chalk.dim('Fingerprint:')} ${fingerprint}`);
          }
        } catch (err: any) {
          console.error(chalk.red(err.message));
          process.exit(1);
        }
        return;
      }

      if (action === 'revoke') {
        if (!payload) {
          console.error(chalk.red('Usage: trellis pair revoke <deviceId> [--push <ws-url>]'));
          process.exit(1);
        }
        const ok = revokeDevice(trellisDir, payload);
        if (!ok) {
          console.error(
            chalk.red(`Device not found or already revoked: ${payload}`),
          );
          process.exit(1);
        }
        console.log(
          chalk.green(`✓ Revoked ${payload} ${opts.push ? '(local + pushed)' : '(local registry only — use --push <ws-url> to notify peers)'}`),
        );

        // Slice D — revocation signal: notify connected peers so their
        // registries update and their resolvers fail closed on the key.
        if (opts.push) {
          try {
            const { WebSocketTransport } = await import(
              '../sync/websocket-transport.js'
            );
            const { getSigningMaterial } = await import(
              '../identity/pairing.js'
            );
            const transport = new WebSocketTransport({
              url: opts.push,
              localPeerId: `revoke-${payload}`,
            });
            await transport.connect();
            const material = getSigningMaterial(trellisDir);
            await transport.send('server', {
              version: 1,
              type: 'device-revoked',
              peerId: `revoke-${payload}`,
              deviceId: payload,
              identityEntityId: material?.identityEntityId ?? '',
              revokedBy: material?.signedWith ?? 'root',
              timestamp: new Date().toISOString(),
            });
            await transport.disconnect();
            console.log(chalk.green(`  ✓ Sent revocation signal to ${opts.push}`));
          } catch (err: any) {
            console.error(
              chalk.yellow(
                `  ⚠ Revoked locally, but failed to notify peers: ${err.message}`,
              ),
            );
          }
        }
        return;
      }

      console.error(
        chalk.red(
          `Unknown action "${action}". Use: start | join | approve | accept | list | revoke`,
        ),
      );
      process.exit(1);
    } catch (err) {
      console.error(chalk.red((err as Error).message));
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// trellis refs
// ---------------------------------------------------------------------------

program
  .command('refs')
  .description('List wiki-link references in files or find backlinks')
  .argument('[file]', 'File to list outgoing refs for')
  .option('-p, --path <path>', 'Repository path', '.')
  .option(
    '--backlinks <entity>',
    'Show all files referencing an entity (e.g. TRL-5)',
  )
  .option('--broken', 'List all broken and stale references')
  .option('--stats', 'Show reference index statistics')
  .action((file, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const { readFileSync } = require('fs');
    const {
      parseFileRefs,
      buildRefIndex,
      getOutgoingRefs,
      getBacklinks,
      getIndexStats,
    } = require('../links/index.js');
    const {
      resolveRef,
      resolveRefs,
      createResolverContext,
    } = require('../links/index.js');
    const { StaleRefRegistry, getDiagnostics } = require('../links/index.js');
    const { issuePrefixSet } = require('../vcs/issue-prefix.js');

    // Build resolver context from engine
    const resolverCtx = createResolverContext(engine);

    // Scan all tracked .md files and source files to build the index
    const trackedFiles = engine.trackedFiles();
    const fileContents: Array<{ path: string; content: string }> = [];
    for (const f of trackedFiles) {
      try {
        const absPath = join(rootPath, f.path);
        const content = readFileSync(absPath, 'utf-8');
        fileContents.push({ path: f.path, content });
      } catch {
        // File may not exist on disk
      }
    }

    const index = buildRefIndex(fileContents, resolverCtx, issuePrefixSet(rootPath));

    // --stats: show index statistics
    if (opts.stats) {
      const stats = getIndexStats(index);
      console.log(chalk.bold('Reference Index Stats\n'));
      console.log(`  ${chalk.dim('Files with refs:')} ${stats.totalFiles}`);
      console.log(`  ${chalk.dim('Total refs:')}      ${stats.totalRefs}`);
      console.log(`  ${chalk.dim('Unique entities:')} ${stats.totalEntities}`);
      return;
    }

    // --backlinks <entity>: show all sources referencing an entity
    if (opts.backlinks) {
      const entity = opts.backlinks;
      // Try common entity ID formats
      const candidates = [
        `issue:${entity}`,
        `file:${entity}`,
        `symbol:${entity}`,
        `identity:${entity}`,
        `milestone:${entity}`,
        `decision:${entity}`,
        entity, // raw entity ID
      ];

      let found = false;
      for (const eid of candidates) {
        const sources = getBacklinks(index, eid);
        if (sources.length > 0) {
          console.log(
            chalk.bold(
              `Backlinks for ${chalk.cyan(eid)} (${sources.length})\n`,
            ),
          );
          for (const s of sources) {
            console.log(
              `  ${chalk.dim(s.filePath)}:${s.line}  ${chalk.dim(`(${s.context})`)}`,
            );
          }
          found = true;
          break;
        }
      }

      if (!found) {
        console.log(chalk.dim(`No references found for: ${entity}`));
      }
      return;
    }

    // --broken: list all broken and stale refs
    if (opts.broken) {
      const registry = new StaleRefRegistry();
      const resolvedIds = new Set<string>();

      // Resolve all refs to build the resolved set
      for (const [, refs] of index.outgoing) {
        for (const ref of refs) {
          const resolved = resolveRef(ref, resolverCtx);
          if (resolved.state === 'resolved' && resolved.entityId) {
            resolvedIds.add(resolved.entityId);
          }
        }
      }

      const diags = getDiagnostics(index, registry, resolvedIds);

      if (diags.length === 0) {
        console.log(chalk.green('✓ No broken or stale references found.'));
        return;
      }

      const stale = diags.filter((d: any) => d.state === 'stale');
      const broken = diags.filter((d: any) => d.state === 'broken');

      if (broken.length > 0) {
        console.log(
          chalk.bold(chalk.red(`Broken references (${broken.length})\n`)),
        );
        for (const d of broken) {
          console.log(
            `  ${chalk.red('✗')} ${d.source.filePath}:${d.source.line}  ${d.message}`,
          );
        }
        console.log();
      }

      if (stale.length > 0) {
        console.log(
          chalk.bold(chalk.yellow(`Stale references (${stale.length})\n`)),
        );
        for (const d of stale) {
          console.log(
            `  ${chalk.yellow('⚠')} ${d.source.filePath}:${d.source.line}  ${d.message}`,
          );
        }
      }
      return;
    }

    // Default: list outgoing refs for a specific file (or all files)
    if (file) {
      const refs = getOutgoingRefs(index, file);
      if (refs.length === 0) {
        console.log(chalk.dim(`No [[...]] references found in: ${file}`));
        return;
      }

      console.log(
        chalk.bold(`References in ${chalk.cyan(file)} (${refs.length})\n`),
      );
      for (const ref of refs) {
        const resolved = resolveRef(ref, resolverCtx);
        const stateIcon =
          resolved.state === 'resolved'
            ? chalk.green('✓')
            : resolved.state === 'stale'
              ? chalk.yellow('⚠')
              : chalk.red('✗');
        const display = ref.alias ?? ref.raw;
        const entityId = resolved.entityId ?? chalk.dim('unresolved');
        console.log(
          `  ${stateIcon} [[${display}]]  → ${entityId}  ${chalk.dim(`L${ref.source.line}`)}`,
        );
      }
    } else {
      // List all files with refs
      const stats = getIndexStats(index);
      if (stats.totalRefs === 0) {
        console.log(
          chalk.dim('No [[...]] references found in any tracked files.'),
        );
        return;
      }

      console.log(
        chalk.bold(
          `References (${stats.totalRefs} across ${stats.totalFiles} files)\n`,
        ),
      );
      for (const [filePath, refs] of index.outgoing) {
        console.log(`  ${chalk.cyan(filePath)} (${refs.length} refs)`);
        for (const ref of refs) {
          const resolved = resolveRef(ref, resolverCtx);
          const stateIcon =
            resolved.state === 'resolved'
              ? chalk.green('✓')
              : resolved.state === 'stale'
                ? chalk.yellow('⚠')
                : chalk.red('✗');
          console.log(
            `    ${stateIcon} [[${ref.raw}]]  ${chalk.dim(`L${ref.source.line}`)}`,
          );
        }
      }
    }
  });

// ---------------------------------------------------------------------------
// trellis search
// ---------------------------------------------------------------------------

program
  .command('search')
  .description('Semantic search across all embedded content')
  .argument('<query>', 'Natural language search query')
  .option('-p, --path <path>', 'Repository path', '.')
  .option('-l, --limit <n>', 'Max results', '10')
  .option(
    '-t, --type <types>',
    'Filter by chunk type(s), comma-separated (issue_title,issue_desc,milestone_msg,markdown,code_entity,doc_comment,summary_md)',
  )
  .action(async (query, opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const { EmbeddingManager } = require('../embeddings/index.js');

    const dbPath = join(rootPath, '.trellis', 'embeddings.db');
    const manager = await EmbeddingManager.create(dbPath);

    try {
      const searchOpts: any = {
        limit: parseInt(opts.limit, 10) || 10,
      };
      if (opts.type) {
        searchOpts.types = opts.type.split(',').map((t: string) => t.trim());
      }

      const results = await manager.search(query, searchOpts);

      if (results.length === 0) {
        console.log(
          chalk.dim(
            'No results found. Try `trellis reindex` to build the index.',
          ),
        );
        return;
      }

      console.log(
        chalk.bold(
          `Search results for ${chalk.cyan(`"${query}"`)} (${results.length})\n`,
        ),
      );

      for (const r of results) {
        const score = (r.score * 100).toFixed(1);
        const typeTag = chalk.dim(`[${r.chunk.chunkType}]`);
        const filePart = r.chunk.filePath
          ? chalk.dim(` ${r.chunk.filePath}`)
          : '';
        const preview = r.chunk.content.slice(0, 120).replace(/\n/g, ' ');

        console.log(`  ${chalk.green(`${score}%`)} ${typeTag}${filePart}`);
        console.log(`    ${chalk.dim(preview)}`);
        console.log();
      }
    } finally {
      manager.close();
    }
  });

// ---------------------------------------------------------------------------
// trellis reindex
// ---------------------------------------------------------------------------

program
  .command('reindex')
  .description('Rebuild the semantic embedding index')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const { EmbeddingManager } = require('../embeddings/index.js');

    const dbPath = join(rootPath, '.trellis', 'embeddings.db');
    const manager = await EmbeddingManager.create(dbPath);

    try {
      console.log(chalk.dim('Loading embedding model…'));
      const result = await manager.reindex(engine);
      console.log(chalk.green(`✓ Indexed ${result.chunks} chunks`));

      const stats = manager.stats();
      console.log(chalk.dim(`  Types: ${JSON.stringify(stats.byType)}`));
    } finally {
      manager.close();
    }
  });

// ---------------------------------------------------------------------------
// trellis ui
// ---------------------------------------------------------------------------

program
  .command('ui')
  .description(
    'Launch the live graph explorer (SvelteKit realtime-app at demo/realtime-app)',
  )
  .option(
    '-p, --path <path>',
    'Repository path (init .trellis if missing)',
    '.',
  )
  .option('--port <port>', 'SvelteKit app port', '4000')
  .option('--trellis-port <port>', 'Trellis graph sidecar port', '3920')
  .option(
    '--legacy',
    'Use legacy client.html System Visualizer instead of the Svelte explorer',
  )
  .option('--no-open', 'Do not auto-open browser')
  .action(async (opts) => {
    const rootPath = resolveRepoRoot(opts.path);
    const appPort = parseInt(opts.port, 10) || 4000;
    const trellisPort = parseInt(opts.trellisPort, 10) || 3920;

    const openBrowser = (url: string) => {
      if (opts.open === false) return;
      const { openBrowser: open } = require('./open-browser.js');
      open(url);
    };

    if (opts.legacy) {
      const { startUIServer } = require('../ui/server.js');
      try {
        const server = await startUIServer({ rootPath, port: appPort });
        const url = `http://localhost:${server.port}`;
        console.log(chalk.yellow('Legacy System Visualizer (client.html)'));
        console.log(chalk.green(`✓ Running at ${chalk.bold(url)}`));
        openBrowser(url);
        process.on('SIGINT', () => {
          server.stop();
          process.exit(0);
        });
      } catch (err: any) {
        console.error(chalk.red(`Failed to start server: ${err.message}`));
        process.exit(1);
      }
      return;
    }

    try {
      const { launchRealtimeExplorer } =
        await import('../ui/launch-explorer.js');
      console.log(chalk.dim(`Workspace: ${rootPath}`));
      console.log(
        chalk.dim('Starting Svelte realtime explorer (sidecar + Vite)…\n'),
      );
      const handle = await launchRealtimeExplorer({
        rootPath,
        appPort,
        trellisPort,
      });
      console.log(
        chalk.green(`✓ Live graph explorer → ${chalk.bold(handle.appUrl)}`),
      );
      console.log(
        chalk.dim(`  Trellis sidecar / inspector → ${handle.trellisUrl}`),
      );
      console.log(chalk.dim('  Press Ctrl+C to stop\n'));
      openBrowser(handle.appUrl);

      process.on('SIGINT', () => {
        handle.stop();
        console.log(chalk.dim('\nExplorer stopped.'));
        process.exit(0);
      });
    } catch (err: any) {
      console.error(chalk.red(`Failed to start explorer: ${err.message}`));
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// Kernel helper — boots a TrellisKernel from a .trellis directory
// ---------------------------------------------------------------------------

async function bootKernel(rootPath: string): Promise<TrellisKernel> {
  const dbPath = join(rootPath, '.trellis', 'kernel.db');
  const { createKernelBackend } = await import('../core/persist/factory.js');
  const { attachStandardMiddleware } =
    await import('../core/kernel/boot-middleware.js');
  const backend = await createKernelBackend(dbPath);
  const { PROVENANCE } = await import('../core/persist/canonical-op.js');
  const kernel = new TrellisKernel({
    backend,
    agentId: `agent:${process.env.USER ?? 'unknown'}`,
    // ADR 0021: this kernel only ever serves the CLI, so provenance is set once
    // at construction rather than threaded through every command.
    provenance: PROVENANCE.cli,
  });
  kernel.boot();
  attachStandardMiddleware(kernel);
  return kernel;
}

function parseAttrPairs(pairs?: string[]): Record<string, any> {
  const attrs: Record<string, any> = {};
  if (!pairs) return attrs;
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    const key = pair.slice(0, eq);
    let val: any = pair.slice(eq + 1);
    if (val === 'true') val = true;
    else if (val === 'false') val = false;
    else if (!isNaN(Number(val)) && val !== '') val = Number(val);
    attrs[key] = val;
  }
  return attrs;
}

/** Prefer VCS-integrated store (ops.json) when inside a TrellisVCS repo. */
async function withGraphStore(
  rootPath: string,
  fn: (ctx: {
    mode: 'vcs' | 'kernel';
    engine?: TrellisVcsEngine;
    kernel?: TrellisKernel;
  }) => Promise<void>,
): Promise<void> {
  if (TrellisVcsEngine.isRepo(rootPath)) {
    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();
    await fn({ mode: 'vcs', engine });
    return;
  }
  const kernel = await bootKernel(rootPath);
  try {
    await fn({ mode: 'kernel', kernel });
  } finally {
    kernel.close();
  }
}

// ---------------------------------------------------------------------------
// trellis entity
// ---------------------------------------------------------------------------

const entityCmd = program
  .command('entity')
  .description('Manage graph entities (generic CRUD)');

entityCmd
  .command('create')
  .description('Create a new entity in the graph')
  .requiredOption('-i, --id <id>', 'Entity ID (e.g. "project:my-app")')
  .requiredOption('-t, --type <type>', 'Entity type (e.g. "Project", "User")')
  .option('-a, --attr <attrs...>', 'Attributes as key=value pairs')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    const attrs = parseAttrPairs(opts.attr);

    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode === 'vcs' && engine) {
        const op = await engine.createStoreEntity(opts.id, opts.type, attrs);
        console.log(chalk.green(`✓ Entity created: ${chalk.bold(opts.id)}`));
        console.log(`  ${chalk.dim('Type:')}  ${opts.type}`);
        console.log(`  ${chalk.dim('Journal:')} ops.json (vcs:storeAssert)`);
        console.log(`  ${chalk.dim('Op:')}    ${op.hash.slice(0, 32)}…`);
        return;
      }
      const result = await kernel!.createEntity(opts.id, opts.type, attrs);
      console.log(chalk.green(`✓ Entity created: ${chalk.bold(opts.id)}`));
      console.log(`  ${chalk.dim('Type:')}  ${opts.type}`);
      console.log(`  ${chalk.dim('Facts:')} ${result.factsDelta.added}`);
      console.log(`  ${chalk.dim('Op:')}    ${result.op.hash.slice(0, 32)}…`);
    });
  });

entityCmd
  .command('get')
  .alias('show')
  .description('Get an entity by ID')
  .argument('<id>', 'Entity ID')
  .option('-p, --path <path>', 'Repository path', '.')
  .option('--json', 'Output as JSON')
  .action(async (id: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);

    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      const entity =
        mode === 'vcs' && engine
          ? engine.getStoreEntity(id)
          : kernel!.getEntity(id);
      if (!entity) {
        console.error(chalk.red(`Entity not found: ${id}`));
        process.exit(1);
      }

      console.log(
        formatEntity(entity, { json: opts.json, style: chalk }).join('\n'),
      );
    });
  });

entityCmd
  .command('update')
  .description('Update attributes on an existing entity')
  .argument('<id>', 'Entity ID')
  .requiredOption('-a, --attr <attrs...>', 'Attributes as key=value pairs')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    const updates = parseAttrPairs(opts.attr);

    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode === 'vcs' && engine) {
        await engine.updateStoreEntity(id, updates);
      } else {
        await kernel!.updateEntity(id, updates);
      }
      console.log(chalk.green(`✓ Updated ${chalk.bold(id)}`));
      for (const [k, v] of Object.entries(updates)) {
        console.log(`  ${chalk.dim(k)} = ${v}`);
      }
    });
  });

entityCmd
  .command('delete')
  .description('Delete an entity and all its facts/links')
  .argument('<id>', 'Entity ID')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);

    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      const entity =
        mode === 'vcs' && engine
          ? engine.getStoreEntity(id)
          : kernel!.getEntity(id);
      if (!entity) {
        console.error(chalk.red(`Entity not found: ${id}`));
        process.exit(1);
      }
      if (mode === 'vcs' && engine) {
        await engine.deleteStoreEntity(id);
      } else {
        await kernel!.deleteEntity(id);
      }
      console.log(chalk.green(`✓ Deleted entity ${chalk.bold(id)}`));
    });
  });

entityCmd
  .command('list')
  .description('List entities, optionally filtered by type')
  .option('-t, --type <type>', 'Filter by entity type')
  .option('-f, --filter <filters...>', 'Attribute filters as key=value')
  .option('--json', 'Output as JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    const filters = parseAttrPairs(opts.filter);

    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      const entities =
        mode === 'vcs' && engine
          ? engine.listStoreEntities(
            opts.type,
            Object.keys(filters).length > 0 ? filters : undefined,
          )
          : kernel!.listEntities(
            opts.type,
            Object.keys(filters).length > 0 ? filters : undefined,
          );

      console.log(
        formatEntityList(entities, {
          type: opts.type,
          json: opts.json,
          style: chalk,
        }).join('\n'),
      );
    });
  });

// ---------------------------------------------------------------------------
// trellis report — derived worklog + epic→telos rollup (ADR 0050 P2)
// ---------------------------------------------------------------------------

function computeReport(engine: any, days: number) {
  const cutoff = Date.now() - days * 86400000;
  const tsOf = (s: any) => {
    const t = Date.parse(String(s ?? ''));
    return Number.isFinite(t) ? t : 0;
  };
  const attrsOf = (rec: any) =>
    Object.fromEntries((rec.facts ?? []).map((f: any) => [f.a, f.v]));
  const store = engine.getEavStore();

  const issues = engine.listIssues();
  const epics = issues.filter((i: any) => (i.issueType ?? 'issue') === 'epic');
  const leaves = issues.filter((i: any) => (i.issueType ?? 'issue') !== 'epic');
  const created = issues.filter((i: any) => i.createdAt && tsOf(i.createdAt) >= cutoff);
  const closed = issues.filter(
    (i: any) => i.status === 'closed' && i.closedAt && tsOf(i.closedAt) >= cutoff,
  );
  const notes = engine
    .listStoreEntities('Note')
    .map((r: any) => ({ id: r.id, ...attrsOf(r) }))
    .filter((n: any) => (n.status ?? 'captured') === 'captured');

  const rootOf = (issueId: string): string | null => {
    const eid = String(issueId).startsWith('issue:')
      ? String(issueId)
      : issueEntityId(String(issueId));
    return (store.getLinksByEntityAndAttribute(eid, 'rootedIn')[0] as any)?.e2 ?? null;
  };

  const epicRows = epics
    .map((e: any) => {
      const kids = leaves.filter((l: any) => (l.parentId ?? '') === e.id);
      return {
        id: e.id,
        title: e.title,
        telos: rootOf(e.id),
        open: kids.filter((k: any) => k.status !== 'closed').length,
        closed: kids.filter((k: any) => k.status === 'closed').length,
        total: kids.length,
      };
    })
    .sort((a: any, b: any) => String(a.id).localeCompare(String(b.id)));

  const telosRows = engine
    .listStoreEntities('Telos')
    .map((r: any) => ({ id: r.id, ...attrsOf(r) }))
    .map((t: any) => {
      const rooted = epicRows.filter((e: any) => e.telos === t.id);
      return {
        id: t.id,
        alias: t.alias ?? null,
        epics: rooted.length,
        open: rooted.reduce((n: number, e: any) => n + e.open, 0),
        closed: rooted.reduce((n: number, e: any) => n + e.closed, 0),
      };
    })
    .sort((a: any, b: any) => String(a.id).localeCompare(String(b.id)));

  const ops = engine.getOps().filter((o: any) => tsOf(o.timestamp) >= cutoff);
  const byKind: Record<string, number> = {};
  for (const o of ops) byKind[o.kind] = (byKind[o.kind] ?? 0) + 1;

  return {
    windowDays: days,
    activity: {
      ops: ops.length,
      issuesCreated: created.length,
      issuesClosed: closed.length,
      notesCaptured: notes.length,
      byKind,
    },
    createdIssues: created.map((i: any) => ({ id: i.id, title: i.title, at: i.createdAt })),
    closedIssues: closed.map((i: any) => ({ id: i.id, title: i.title, at: i.closedAt })),
    epics: epicRows,
    unrootedEpics: epicRows.filter((e: any) => !e.telos).map((e: any) => e.id),
    telos: telosRows,
  };
}

program
  .command('report')
  .description('Derived worklog + epic→telos rollup (ADR 0050 P2)')
  .option('-d, --days <n>', 'Window in days', '7')
  .option('--day', 'Shorthand for a one-day window')
  .option('--json', 'Emit machine-readable JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    const days = opts.day ? 1 : parseInt(opts.days, 10) || 7;
    await withGraphStore(rootPath, async ({ mode, engine }) => {
      if (mode !== 'vcs' || !engine) {
        console.error(chalk.red('report requires a Trellis VCS repo'));
        process.exit(1);
      }
      const r = computeReport(engine, days);
      if (opts.json) {
        console.log(JSON.stringify(r, null, 2));
        return;
      }
      console.log(chalk.bold(`Report — last ${r.windowDays}d\n`));
      console.log(chalk.bold('Activity'));
      console.log(
        `  ops ${r.activity.ops} · +${r.activity.issuesCreated} issues · -${r.activity.issuesClosed} closed · ${r.activity.notesCaptured} notes captured`,
      );
      if (r.createdIssues.length) {
        console.log(chalk.dim('  created:'));
        for (const i of r.createdIssues.slice(0, 10)) {
          console.log(`    ${chalk.cyan(i.id)} ${i.title ?? ''}`);
        }
      }
      if (r.closedIssues.length) {
        console.log(chalk.dim('  closed:'));
        for (const i of r.closedIssues.slice(0, 10)) {
          console.log(`    ${chalk.cyan(i.id)} ${i.title ?? ''}`);
        }
      }
      console.log('');
      console.log(chalk.bold(`Epics (${r.epics.length})`));
      for (const e of r.epics) {
        const root = e.telos ? chalk.dim(`→ ${e.telos}`) : chalk.yellow('unrooted');
        console.log(
          `  ${chalk.cyan(e.id)} ${e.title ?? ''} — ${e.open} open / ${e.closed} closed ${root}`,
        );
      }
      if (r.telos.length) {
        console.log('');
        console.log(chalk.bold(`Telos (${r.telos.length})`));
        for (const t of r.telos) {
          console.log(
            `  ${chalk.cyan(t.id)} ${t.alias ?? ''} — ${t.epics} epics · ${t.open} open / ${t.closed} closed`,
          );
        }
      }
    });
  });

// ---------------------------------------------------------------------------
// trellis mirror — generated derived index (ADR 0050 d3)
// ---------------------------------------------------------------------------

function mirrorSlug(p: string): string {
  return p
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

/** Deterministic markdown index derived from the graph. No timestamps. */
function generateIndex(engine: any): string {
  const esc = (s: any) => String(s ?? '').replace(/\r?\n/g, ' ').trim();
  const byId = (a: any, b: any) => String(a.id).localeCompare(String(b.id));
  const line = (i: any) =>
    `${i.id}${i.priority ? ` [${i.priority}]` : ''} ${esc(i.title)}`.trimEnd();

  const issues = engine.listIssues();
  const epics = issues.filter((i: any) => (i.issueType ?? 'issue') === 'epic');
  const leaves = issues.filter((i: any) => (i.issueType ?? 'issue') !== 'epic');
  const byStatus: Record<string, any[]> = {};
  for (const i of leaves) (byStatus[i.status ?? 'unknown'] ??= []).push(i);
  const order = ['in_progress', 'paused', 'queue', 'backlog', 'closed'];
  const statuses = Object.keys(byStatus).sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
  });

  const cycles = engine
    .listStoreEntities('Cycle')
    .map((r: any) => ({ id: r.id, ...cycleAttrs(r) }))
    .sort(byId);
  const notes = engine
    .listStoreEntities('Note')
    .map((r: any) => ({ id: r.id, ...noteEntityAttrs(r) }))
    .filter((n: any) => (n.status ?? 'captured') === 'captured')
    .sort(byId);

  const out: string[] = [];
  out.push('# Trellis — generated index', '');
  out.push('> Generated from the graph. Do not edit by hand.', '');

  out.push(`## Epics (${epics.length})`, '');
  if (epics.length === 0) out.push('_none_');
  for (const e of epics.sort(byId)) {
    const open = leaves.filter((l: any) => (l.parentId ?? '') === e.id).length;
    out.push(`- ${line(e)} — ${open} open leaf${open === 1 ? '' : 's'}`);
  }
  out.push('');

  out.push(`## Cycles (${cycles.length})`, '');
  if (cycles.length === 0) out.push('_none_');
  for (const c of cycles) {
    const members = engine
      .getEavStore()
      .getLinksByEntityAndAttribute(c.id, 'includes').length;
    out.push(
      `- ${c.id} — target ${esc(c.targetDate) || '—'} · ${esc(c.status)} · ${members} issue${members === 1 ? '' : 's'}`,
    );
  }
  out.push('');

  for (const st of statuses) {
    const group = byStatus[st].sort(byId);
    out.push(`## ${st} (${group.length})`, '');
    for (const i of group) out.push(`- ${line(i)}`);
    out.push('');
  }

  out.push(`## Notes awaiting triage (${notes.length})`, '');
  if (notes.length === 0) out.push('_none_');
  for (const n of notes) out.push(`- ${n.id} — ${esc(n.text)}`);
  out.push('');
  return out.join('\n');
}

program
  .command('mirror')
  .description('Generate a derived index from the graph; detect staleness (ADR 0050 d3)')
  .argument('[path]', 'Mirror file path')
  .option('--write', 'Write the generated index to <path> and record it')
  .option('--check', 'Check recorded mirrors for staleness (exit 1 if any differ)')
  .option('--json', 'Emit machine-readable JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (pathArg: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    await withGraphStore(rootPath, async ({ mode, engine }) => {
      if (mode !== 'vcs' || !engine) {
        console.error(chalk.red('mirror requires a Trellis VCS repo'));
        process.exit(1);
      }
      const content = generateIndex(engine);

      if (opts.check) {
        const results: any[] = [];
        for (const rec of engine.listStoreEntities('Mirror')) {
          const m: Record<string, any> = { id: rec.id, ...cycleAttrs(rec) };
          let status = 'ok';
          try {
            if (readFileSync(String(m.path ?? ''), 'utf8') !== content) status = 'stale';
          } catch {
            status = 'missing';
          }
          results.push({ path: m.path, status });
        }
        const stale = results.some((r) => r.status !== 'ok');
        if (opts.json) {
          console.log(JSON.stringify({ mirrors: results, stale }, null, 2));
        } else if (results.length === 0) {
          console.log(chalk.dim('No mirrors recorded. Run: trellis mirror <path> --write'));
        } else {
          for (const r of results) {
            console.log(
              `${r.status === 'ok' ? chalk.green('✓') : chalk.yellow('!')} ${r.path} — ${r.status}`,
            );
          }
        }
        process.exitCode = stale ? 1 : 0;
        return;
      }

      if (opts.write) {
        if (!pathArg) {
          console.error(chalk.red('mirror --write requires a <path>'));
          process.exit(1);
        }
        const abs = resolve(rootPath, pathArg);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, 'utf8');
        await engine.createStoreEntity(`mirror:${mirrorSlug(pathArg)}`, 'Mirror', {
          path: abs,
          generatedAt: new Date().toISOString(),
        });
        console.log(`${chalk.green('✓')} wrote ${chalk.bold(pathArg)} (${content.length} bytes)`);
        return;
      }

      console.log(content);
    });
  });

// ---------------------------------------------------------------------------
// trellis cadence — derived due-check with teeth (ADR 0050 d4)
// ---------------------------------------------------------------------------

function mirrorCadenceSignals(engine: any): CadenceSignal[] {
  const signals: CadenceSignal[] = [];
  // Structural: recorded mirrors that no longer match a fresh generation.
  try {
    for (const rec of engine.listStoreEntities('Mirror')) {
      const m: Record<string, any> = { id: rec.id, ...cycleAttrs(rec) };
      const p = String(m.path ?? '');
      if (!p) continue;
      let onDisk: string;
      try {
        onDisk = readFileSync(p, 'utf8');
      } catch {
        signals.push({ kind: 'mirror-missing', message: `${p} recorded but missing` });
        continue;
      }
      if (onDisk !== generateIndex(engine)) {
        signals.push({
          kind: 'mirror-stale',
          message: `${p} is stale (run: trellis mirror ${p} --write)`,
        });
      }
    }
  } catch {
    // fs unavailable — skip the mirror signal
  }
  return signals;
}

/** Due-check (ADR 0050): cycles + notes via the shared operator read; mirrors here. */
function computeCadence(
  engine: any,
  opts: { noteDays?: number } = {},
): { due: boolean; signals: Array<{ kind: string; message: string }> } {
  return buildCadence(engine, {
    noteDays: opts.noteDays,
    mirrorCheck: mirrorCadenceSignals,
  });
}

program
  .command('cadence')
  .description('Derived due-check — overdue cycles, note debt, stale lanes (ADR 0050)')
  .option('-d, --note-days <n>', 'Note triage age threshold in days', '14')
  .option('--lanes', 'Include lane hygiene (stale/abandoned lanes) in the due-check')
  .option(
    '--dispatch',
    'Execute lane dispositions (implies --lanes; runs the lane gc sweep)',
  )
  .option('--json', 'Emit machine-readable JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    const noteDays = parseInt(opts.noteDays, 10) || 14;
    await withGraphStore(rootPath, async ({ mode, engine }) => {
      if (mode !== 'vcs' || !engine) {
        console.error(chalk.red('cadence requires a Trellis VCS repo'));
        process.exit(1);
      }
      const c = computeCadence(engine, { noteDays });

      // Lane hygiene (TRL-407/TRL-88): classify lanes and, with --dispatch,
      // execute dispositions. This is the scheduler's repo-aware sweep — the
      // tenant cron cannot run it (lanes are VCS-engine-scoped).
      if (opts.lanes || opts.dispatch) {
        const { gcLanes } = await import('../vcs/lane-gc.js');
        const rows = await gcLanes(engine, { apply: !!opts.dispatch });
        for (const row of rows) {
          if (row.disposition === 'leave') continue;
          c.signals.push({
            kind: `lane-${row.disposition}`,
            message: `lane ${row.laneId.slice(0, 13)} → ${row.disposition} (${row.boundIssue ?? 'no issue'}, ${row.opCount} ops)${opts.dispatch ? ' [dispatched]' : ''}`,
          });
        }
        c.due = c.signals.length > 0;
      }

      if (opts.json) {
        console.log(JSON.stringify(c, null, 2));
      } else if (!c.due) {
        console.log(chalk.green('✓ Cadence clear — nothing overdue.'));
      } else {
        console.log(
          chalk.yellow(
            `Cadence due — ${c.signals.length} signal${c.signals.length === 1 ? '' : 's'}:`,
          ),
        );
        for (const s of c.signals) console.log(`  ${chalk.yellow('•')} ${s.message}`);
      }
      process.exitCode = c.due ? 1 : 0;
    });
  });

// ---------------------------------------------------------------------------
// trellis note — operator-scoped capture (ADR 0050)
// ---------------------------------------------------------------------------


function printNoteList(records: any[], opts: any): void {
  const live = opts.all
    ? records
    : records.filter((r) => (noteEntityAttrs(r).status ?? 'captured') === 'captured');
  if (opts.json) {
    console.log(
      JSON.stringify(
        { notes: live.map((r) => ({ id: r.id, ...noteEntityAttrs(r) })) },
        null,
        2,
      ),
    );
    return;
  }
  if (live.length === 0) {
    console.log(chalk.dim('No notes. Capture one: trellis note add "…"'));
    return;
  }
  for (const r of live) {
    const a = noteEntityAttrs(r);
    const ts = a.createdAt ? chalk.dim(String(a.createdAt).slice(0, 16)) : '';
    const tag = a.tags ? chalk.dim(` [${a.tags}]`) : '';
    console.log(`${chalk.cyan(r.id)}  ${ts}${tag}`);
    console.log(`  ${a.text ?? ''}`);
  }
}

const noteCmd = program
  .command('note')
  .description('Capture operator notes — durable, no commitment (ADR 0050)');

noteCmd
  .command('add')
  .alias('new')
  .description('Capture a note')
  .argument('<text...>', 'Note text')
  .option('-t, --tag <tags...>', 'Tags')
  .option('-r, --ref <refs...>', 'Related refs (issue:, doc:, …)')
  .option('--json', 'Emit machine-readable JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (textParts: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    const text = (Array.isArray(textParts) ? textParts : [textParts]).join(' ');
    if (!text) {
      console.error(chalk.red('Usage: trellis note add "<text>"'));
      process.exit(1);
    }
    const id = `note:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const attrs: Record<string, any> = {
      text,
      status: 'captured',
      createdAt: new Date().toISOString(),
    };
    if (opts.tag) attrs.tags = (Array.isArray(opts.tag) ? opts.tag : [opts.tag]).join(',');
    if (opts.ref) attrs.refs = (Array.isArray(opts.ref) ? opts.ref : [opts.ref]).join(',');

    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode === 'vcs' && engine) {
        await engine.createStoreEntity(id, 'Note', attrs);
      } else {
        await kernel!.createEntity(id, 'Note', attrs);
      }
      if (opts.json) {
        console.log(JSON.stringify({ id, ...attrs }));
        return;
      }
      console.log(`${chalk.green('✓')} ${chalk.bold(id)}`);
      console.log(`  ${text}`);
    });
  });

noteCmd
  .command('list')
  .description('List captured notes')
  .option('--all', 'Include archived notes')
  .option('--json', 'Emit machine-readable JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      const recs =
        mode === 'vcs' && engine
          ? engine.listStoreEntities('Note')
          : kernel!.listEntities('Note');
      printNoteList(opts.all ? recs : recs, opts);
    });
  });

noteCmd
  .command('show')
  .description('Show a note')
  .argument('<id>', 'Note ID')
  .option('--json', 'Emit machine-readable JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      const rec =
        mode === 'vcs' && engine
          ? engine.getStoreEntity(id)
          : kernel!.getEntity(id);
      if (!rec) {
        console.error(chalk.red(`Note not found: ${id}`));
        process.exit(1);
      }
      console.log(JSON.stringify({ id: rec.id, ...noteEntityAttrs(rec) }, null, 2));
    });
  });

noteCmd
  .command('archive')
  .description('Archive a note (retire without promoting)')
  .argument('<id>', 'Note ID')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode === 'vcs' && engine) {
        await engine.updateStoreEntity(id, { status: 'archived' });
      } else {
        await kernel!.createEntity(id, 'Note', { status: 'archived' });
      }
      console.log(`${chalk.green('✓')} archived ${chalk.bold(id)}`);
    });
  });

noteCmd
  .command('promote')
  .description('Promote a note into committed work — the deliberate act (ADR 0050)')
  .argument('<id>', 'Note ID')
  .option('--issue', 'Create an issue from the note (default)')
  .option('--epic', 'Create an epic from the note')
  .option('--cycle <cycle>', 'Add the promoted issue to a cycle')
  .option('-P, --priority <priority>', 'Priority', 'medium')
  .option('-l, --labels <labels>', 'Comma-separated labels')
  .option('--json', 'Emit machine-readable JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode !== 'vcs' || !engine) {
        console.error(chalk.red('note promote requires a Trellis VCS repo'));
        process.exit(1);
      }
      const rec = engine.getStoreEntity(id);
      if (!rec || rec.type !== 'Note') {
        console.error(chalk.red(`Note not found: ${id}`));
        process.exit(1);
      }
      const a = noteEntityAttrs(rec);
      if (a.status === 'promoted') {
        console.error(chalk.yellow(`Note ${id} is already promoted → ${a.promotedTo ?? '?'}`));
        process.exit(1);
      }
      const text = String(a.text ?? '').trim();
      const title = (text.split('\n')[0] ?? '').replace(/\s+/g, ' ').trim().slice(0, 72) || id;
      const labels = opts.labels
        ? opts.labels.split(',').map((l: string) => l.trim()).filter(Boolean)
        : undefined;

      const op = await engine.createIssue(title, {
        issueType: opts.epic ? 'epic' : 'issue',
        priority: opts.priority,
        labels,
        description: text,
      });
      const issueId = op.vcs?.issueId;

      if (opts.cycle) {
        await engine.addStoreLink(
          cycleSlugId(opts.cycle),
          'includes',
          issueEntityId(String(issueId)),
        );
      }

      await engine.updateStoreEntity(id, {
        status: 'promoted',
        promotedTo: String(issueId),
        promotedAt: new Date().toISOString(),
      });

      if (opts.json) {
        console.log(JSON.stringify({ note: id, promotedTo: issueId, cycle: opts.cycle ?? null }));
        return;
      }
      console.log(`${chalk.green('✓')} promoted ${chalk.bold(id)} → ${chalk.bold(String(issueId))}`);
      console.log(`  ${chalk.dim('Title:')} ${title}`);
      if (opts.cycle) console.log(`  ${chalk.dim('Cycle:')} ${cycleSlugId(opts.cycle)}`);
    });
  });

// Bare `trellis note` lists (parity with `trellis decision`).
noteCmd.action(async (opts: any) => {
  const rootPath = resolveRepoRoot(opts?.path ?? '.');
  await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
    const recs =
      mode === 'vcs' && engine
        ? engine.listStoreEntities('Note')
        : kernel!.listEntities('Note');
    printNoteList(recs, opts ?? {});
  });
});

// ---------------------------------------------------------------------------
// trellis wip — derived operator snapshot (ADR 0050)
// ---------------------------------------------------------------------------

program
  .command('wip')
  .description('Derived snapshot — active / queue / shipped / next / cycles / notes (ADR 0050)')
  .option('-d, --days <n>', 'Recently-shipped window in days', '7')
  .option('-n, --limit <n>', 'Max items per section', '10')
  .option('--json', 'Emit machine-readable JSON (no color)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    const days = parseInt(opts.days, 10) || 7;
    const limit = parseInt(opts.limit, 10) || 10;

    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode !== 'vcs' || !engine) {
        console.error(chalk.red('trellis wip requires a Trellis VCS repo'));
        process.exit(1);
      }
      const { active, paused, queued, shipped, next, blocked, cycles, notes } = buildWip(
        engine,
        { days, limit },
      );

      if (opts.json) {
        console.log(
          JSON.stringify(
            { active, paused, queued, shipped, next, blocked, cycles, notes },
            null,
            2,
          ),
        );
        return;
      }

      const line = (i: any) =>
        `  ${chalk.cyan(i.id)} ${i.priority ? chalk.dim(`[${i.priority}]`) : ''} ${i.title ?? ''}`;
      console.log(chalk.bold('WIP\n'));
      const cadence = computeCadence(engine);
      if (cadence.due) {
        console.log(
          chalk.yellow(
            `Cadence due (${cadence.signals.length}): ${cadence.signals
              .map((s: any) => s.message)
              .join('; ')}\n`,
          ),
        );
      }
      console.log(chalk.bold(`Active (${active.length})`));
      active.slice(0, limit).forEach((i) => console.log(line(i)));
      if (paused.length) {
        console.log(chalk.bold(`\nPaused (${paused.length})`));
        paused.forEach((i) => console.log(line(i)));
      }
      if (queued.length) {
        console.log(chalk.bold(`\nQueue (${queued.length})`));
        queued.slice(0, limit).forEach((i) => console.log(line(i)));
      }
      console.log(chalk.bold(`\nShipped (last ${days}d, ${shipped.length})`));
      shipped.slice(0, limit).forEach((i) => console.log(line(i)));
      console.log(chalk.bold(`\nNext (${next.length})`));
      next.forEach((i) => console.log(line(i)));
      if (blocked.length) {
        // Surfaced, not hidden (ADR 0070 d3). A blocker that is closed means
        // nothing actually holds the item, so it reads as ready rather than
        // as a wall.
        console.log(chalk.bold(`\nBlocked (${blocked.length})`));
        for (const b of blocked) {
          const why = b.blockers
            .map((x) =>
              x.isOpen
                ? `${chalk.cyan(x.id)}${x.status ? chalk.dim(` ${x.status}`) : ''}`
                : chalk.dim(`${x.id} ${x.status ?? 'missing'} (clear)`),
            )
            .join(', ');
          const flag = b.stale ? chalk.green(' [unblocked: blocker closed]') : '';
          console.log(`${line(b.issue)}${chalk.dim(' <- ')}${why}${flag}`);
        }
      }
      if (cycles.length) {
        console.log(chalk.bold(`\nCycles (${cycles.length})`));
        for (const c of cycles.slice(0, limit)) {
          const when =
            c.daysLeft == null
              ? ''
              : c.daysLeft < 0
                ? chalk.red(`${-c.daysLeft}d overdue`)
                : chalk.dim(`${c.daysLeft}d left`);
          console.log(
            `  ${chalk.cyan(c.id)} ${chalk.dim(String(c.targetDate ?? ''))} ${when} ${chalk.dim(`· ${c.members} issue${c.members === 1 ? '' : 's'}`)}`,
          );
        }
      }
      if (notes.length) {
        console.log(chalk.bold(`\nNotes awaiting triage (${notes.length})`));
        notes
          .slice(0, limit)
          .forEach((n: any) => console.log(`  ${chalk.cyan(n.id)} ${n.text ?? ''}`));
      }
    });
  });

// ---------------------------------------------------------------------------
// trellis telos — strategic roots for epics (ADR 0026 d4 / ADR 0050 P2)
// ---------------------------------------------------------------------------

function telosSlugId(input: string): string {
  const raw = input.startsWith('telos:') ? input.slice(6) : input;
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `telos:${slug}`;
}

function rootedCounts(engine: any): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const l of engine.getEavStore().getLinksByAttribute('rootedIn') as any[]) {
    counts[l.e2] = (counts[l.e2] ?? 0) + 1;
  }
  return counts;
}

const adrCmd = program
  .command('adr')
  .description('Decisions (ADRs) as data — status, dependencies, and what they unblock (ADR 0070)');

adrCmd
  .command('list')
  .description('List decisions with status, newest first, and how many depend on each')
  .option('-s, --status <status>', 'Filter by status: proposed, accepted, superseded')
  .option('-n, --limit <n>', 'Max rows', parseInt as any)
  .option('--json', 'Emit machine-readable JSON (no color)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action((opts) => {
    const root = resolveRepoRoot(opts.path);
    let decisions = readDecisions(root);
    if (opts.status) {
      const want = String(opts.status).toLowerCase();
      decisions = decisions.filter((d) => d.status === want);
    }
    if (opts.limit) decisions = decisions.slice(0, opts.limit);

    if (opts.json) {
      const all = readDecisions(root);
      console.log(JSON.stringify(decisions.map((d) => ({ ...d, ...decisionDependents(all, d.number) })), null, 2));
      return;
    }

    if (!decisions.length) {
      console.log(chalk.dim('No ADRs found under docs/adr.'));
      return;
    }

    const all = readDecisions(root);
    const color = (s: string) =>
      s === 'proposed' ? chalk.yellow(s)
        : s === 'accepted' ? chalk.green(s)
        : s === 'superseded' ? chalk.dim(s)
        : chalk.red(s);
    console.log(chalk.bold('Decisions\n'));
    for (const d of decisions) {
      const { dependedOnBy } = decisionDependents(all, d.number);
      const deps = dependedOnBy.length
        ? chalk.cyan(` <-${dependedOnBy.length}`)
        : '';
      console.log(
        `  ${chalk.cyan(d.number)} ${color(d.status).padEnd(12)} ${d.title}${deps}`,
      );
    }
    const proposed = all.filter((d) => d.status === 'proposed');
    const waiting = proposed.filter((d) => decisionDependents(all, d.number).dependedOnBy.length > 0);
    if (waiting.length) {
      console.log(
        chalk.yellow(
          `\n${waiting.length} proposed decision${waiting.length === 1 ? '' : 's'} have decisions waiting on ${waiting.length === 1 ? 'it' : 'them'}:`,
        ),
      );
      for (const d of waiting) {
        const { dependedOnBy } = decisionDependents(all, d.number);
        console.log(`  ${chalk.cyan(d.number)} unblocks ${dependedOnBy.map((n) => chalk.cyan(n)).join(', ')}`);
      }
    }
  });

adrCmd
  .command('show')
  .description('One decision: status, dependencies, and what it unblocks')
  .argument('<number>', 'ADR number, e.g. 0070')
  .option('--json', 'Emit machine-readable JSON (no color)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action((number, opts) => {
    const root = resolveRepoRoot(opts.path);
    const all = readDecisions(root);
    const want = String(number).padStart(4, '0');
    const d = all.find((x) => x.number === want) ?? all.find((x) => x.number === String(number));
    if (!d) {
      console.error(chalk.red(`No ADR ${number} under docs/adr.`));
      process.exitCode = 1;
      return;
    }
    const rel = decisionDependents(all, d.number);
    if (opts.json) {
      console.log(JSON.stringify({ ...d, ...rel }, null, 2));
      return;
    }
    const titleOf = (n: string) => all.find((x) => x.number === n)?.title ?? '(missing)';
    console.log(chalk.bold(`${d.number}: ${d.title}\n`));
    console.log(`  Status:    ${d.status}`);
    if (d.date) console.log(`  Date:      ${d.date}`);
    console.log(`  File:      ${d.relPath}`);
    if (d.dependsOn.length) {
      console.log(`  Depends on:`);
      for (const n of d.dependsOn) {
        const dep = all.find((x) => x.number === n);
        console.log(`    ${chalk.cyan(n)} ${dep ? chalk.dim(`(${dep.status})`) : chalk.red('(missing)')} ${titleOf(n)}`);
      }
    }
    if (rel.dependedOnBy.length) {
      console.log(`  Depended on by:`);
      for (const n of rel.dependedOnBy) {
        const dep = all.find((x) => x.number === n);
        console.log(`    ${chalk.cyan(n)} ${dep ? chalk.dim(`(${dep.status})`) : ''} ${titleOf(n)}`);
      }
    }
    if (d.supersedes.length) console.log(`  Supersedes: ${d.supersedes.join(', ')}`);
    if (rel.supersededBy) console.log(`  Superseded by: ${rel.supersededBy}`);
    if (d.amends.length) console.log(`  Amends:    ${d.amends.join(', ')}`);
  });

adrCmd
  .command('sync')
  .description('Create or update a decision entity per ADR file, so graph edges exist (idempotent)')
  .option('--dry-run', 'Report what would change without writing')
  .option('--json', 'Emit machine-readable JSON (no color)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts) => {
    const root = resolveRepoRoot(opts.path);
    const decisions = readDecisions(root);
    if (!decisions.length) {
      console.error(chalk.red('No ADRs found under docs/adr.'));
      process.exitCode = 1;
      return;
    }

    await withGraphStore(root, async ({ mode, engine, kernel }) => {
      const vcs = mode === 'vcs' && engine;
      const records = vcs
        ? engine.listStoreEntities('Decision', undefined, { includeVcs: true })
        : kernel!.listEntities('Decision');
      const existing = new Map<string, Record<string, unknown>>(
        records.map((r: any) => [r.id, Object.fromEntries((r.facts ?? []).map((f: any) => [f.a, f.v]))]),
      );
      const store = vcs ? engine.getEavStore() : kernel!.getStore();
      const linksOf = (id: string, attr: string): Set<string> =>
        new Set(store.getLinksByEntityAndAttribute(id, attr).map((l: any) => l.e2));

      let created = 0;
      let updated = 0;
      let unchanged = 0;
      let linksAdded = 0;
      let linksRemoved = 0;
      const report: Array<{ id: string; action: string; changed?: string[] }> = [];

      for (const d of decisions) {
        // ADR-shaped facts only. The tool-trace fields `decisionRecord` writes
        // (toolName, toolInput, ok, ...) are deliberately absent: an ADR and a
        // tool trace share a type but not a shape, and inventing empty tool
        // fields would make the two indistinguishable.
        const attrs: Record<string, any> = {
          number: d.number,
          title: d.title,
          status: d.status,
          source: 'adr',
          adrPath: d.relPath,
        };
        if (d.date) attrs.date = d.date;

        // Reconcile, don't replay: write only what differs, so a re-run on an
        // unchanged repo appends no ops. Links are a multiset in the store, so
        // re-adding an existing edge would duplicate it.
        const current = existing.get(d.id);
        const changed = current
          ? Object.keys(attrs).filter((k) => current[k] !== attrs[k])
          : Object.keys(attrs);
        const action = !current ? 'create' : changed.length ? 'update' : 'unchanged';

        const edges: Array<[string, string[]]> = [
          ['dependsOn', d.dependsOn],
          ['supersedes', d.supersedes],
        ];
        const toAdd: Array<[string, string]> = [];
        const toRemove: Array<[string, string]> = [];
        for (const [attr, nums] of edges) {
          const want = new Set(nums.map((n) => `decision:${n}`));
          const have = current ? linksOf(d.id, attr) : new Set<string>();
          for (const t of want) if (!have.has(t)) toAdd.push([attr, t]);
          for (const t of have) if (!want.has(t)) toRemove.push([attr, t]);
        }

        if (action === 'create') created++;
        else if (action === 'update') updated++;
        else unchanged++;
        linksAdded += toAdd.length;
        linksRemoved += toRemove.length;
        if (action !== 'unchanged' || toAdd.length || toRemove.length) {
          report.push({ id: d.id, action, ...(action === 'update' ? { changed } : {}) });
        }
        if (opts.dryRun) continue;

        const patch = Object.fromEntries(changed.map((k) => [k, attrs[k]]));
        if (vcs) {
          if (action === 'create') await engine.createStoreEntity(d.id, 'Decision', attrs);
          else if (action === 'update') await engine.updateStoreEntity(d.id, patch);
          for (const [attr, t] of toAdd) await engine.addStoreLink(d.id, attr, t);
          for (const [attr, t] of toRemove) await engine.removeStoreLink(d.id, attr, t);
        } else {
          if (action === 'create') await kernel!.createEntity(d.id, 'Decision', attrs);
          else if (action === 'update') await kernel!.updateEntity(d.id, patch);
          for (const [attr, t] of toAdd) await kernel!.addLink(d.id, attr, t);
          for (const [attr, t] of toRemove) await kernel!.removeLink(d.id, attr, t);
        }
      }

      if (opts.json) {
        console.log(
          JSON.stringify(
            { created, updated, unchanged, linksAdded, linksRemoved, total: decisions.length, report },
            null,
            2,
          ),
        );
        return;
      }
      const verb = opts.dryRun ? 'would ' : '';
      console.log(
        `${chalk.green('✓')} ${verb}create ${created}, ${verb}update ${updated}, unchanged ${unchanged} of ${decisions.length} decisions; ` +
          `links ${verb}added ${linksAdded}, ${verb}removed ${linksRemoved}`,
      );
      if (opts.dryRun) {
        console.log(chalk.dim('  (dry run: nothing written)'));
      }
    });
  });

const telosCmd = program
  .command('telos')
  .description('Strategic roots — epics roll up to a telos (ADR 0026 d4)');

telosCmd
  .command('add')
  .alias('new')
  .description('Create a telos')
  .argument('<alias>', 'Telos alias (becomes telos:<slug>)')
  .option('--json', 'Emit machine-readable JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (alias: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    const id = telosSlugId(alias);
    const attrs: Record<string, any> = { alias, createdAt: new Date().toISOString() };
    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode === 'vcs' && engine) await engine.createStoreEntity(id, 'Telos', attrs);
      else await kernel!.createEntity(id, 'Telos', attrs);
      if (opts.json) {
        console.log(JSON.stringify({ id, ...attrs }));
        return;
      }
      console.log(`${chalk.green('✓')} ${chalk.bold(id)}`);
    });
  });

telosCmd
  .command('list')
  .description('List telos (with rooted epic counts)')
  .option('--json', 'Emit machine-readable JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    await withGraphStore(rootPath, async ({ mode, engine }) => {
      if (mode !== 'vcs' || !engine) {
        console.error(chalk.red('telos requires a Trellis VCS repo'));
        process.exit(1);
      }
      const counts = rootedCounts(engine);
      const rows = engine
        .listStoreEntities('Telos')
        .map((r: any) => ({ id: r.id, alias: cycleAttrs(r).alias ?? null, epics: counts[r.id] ?? 0 }))
        .sort((x: any, y: any) => String(x.id).localeCompare(String(y.id)));
      if (opts.json) {
        console.log(JSON.stringify({ telos: rows }, null, 2));
        return;
      }
      if (rows.length === 0) {
        console.log(chalk.dim('No telos. Create one: trellis telos add <alias>'));
        return;
      }
      for (const t of rows) {
        console.log(
          `${chalk.cyan(t.id)}  ${chalk.dim(`${t.epics} epic${t.epics === 1 ? '' : 's'}`)}  ${t.alias ?? ''}`,
        );
      }
    });
  });

telosCmd
  .command('show')
  .description('Show a telos and its rooted epics')
  .argument('<id>', 'Telos ID (telos:<slug> or bare slug)')
  .option('--json', 'Emit machine-readable JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (idArg: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    const id = telosSlugId(idArg);
    await withGraphStore(rootPath, async ({ mode, engine }) => {
      if (mode !== 'vcs' || !engine) {
        console.error(chalk.red('telos requires a Trellis VCS repo'));
        process.exit(1);
      }
      const rec = engine.getStoreEntity(id);
      if (!rec) {
        console.error(chalk.red(`Telos not found: ${id}`));
        process.exit(1);
      }
      const links = (engine.getEavStore().getLinksByAttribute('rootedIn') as any[]).filter(
        (l) => l.e2 === id,
      );
      const epics = links
        .map((l) => {
          const eid = String(l.e1 ?? '');
          const issue = eid.startsWith('issue:') ? engine.getIssue(eid.slice(6)) : null;
          return { id: eid, title: issue?.title ?? '' };
        })
        .sort((a, b) => a.id.localeCompare(b.id));
      const a = cycleAttrs(rec);
      if (opts.json) {
        console.log(JSON.stringify({ id, ...a, epics }, null, 2));
        return;
      }
      console.log(chalk.bold(id));
      console.log(`  ${chalk.dim('alias:')} ${a.alias ?? ''}`);
      console.log(chalk.bold(`\nEpics (${epics.length})`));
      for (const e of epics) console.log(`  ${chalk.cyan(e.id)} ${e.title}`);
    });
  });

telosCmd
  .command('root')
  .description('Root an epic in a telos (epic —[rootedIn]→ telos)')
  .argument('<epic>', 'Epic issue ID (e.g. TRL-1)')
  .argument('<telos>', 'Telos ID')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (epic: any, telosArg: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    const tid = telosSlugId(telosArg);
    await withGraphStore(rootPath, async ({ mode, engine }) => {
      if (mode !== 'vcs' || !engine) {
        console.error(chalk.red('telos requires a Trellis VCS repo'));
        process.exit(1);
      }
      const src = String(epic).startsWith('issue:') ? String(epic) : issueEntityId(String(epic));
      await engine.addStoreLink(src, 'rootedIn', tid);
      console.log(`${chalk.green('✓')} ${chalk.bold(src)} —[rootedIn]→ ${chalk.bold(tid)}`);
    });
  });

// Bare `trellis telos` lists.
telosCmd.action(async (opts: any) => {
  const rootPath = resolveRepoRoot(opts?.path ?? '.');
  await withGraphStore(rootPath, async ({ mode, engine }) => {
    if (mode !== 'vcs' || !engine) {
      console.log(chalk.dim('No telos.'));
      return;
    }
    const counts = rootedCounts(engine);
    const rows = engine
      .listStoreEntities('Telos')
      .map((r: any) => ({ id: r.id, alias: cycleAttrs(r).alias ?? null, epics: counts[r.id] ?? 0 }));
    if (rows.length === 0) {
      console.log(chalk.dim('No telos. Create one: trellis telos add <alias>'));
      return;
    }
    for (const t of rows) {
      console.log(
        `${chalk.cyan(t.id)}  ${chalk.dim(`${t.epics} epic${t.epics === 1 ? '' : 's'}`)}  ${t.alias ?? ''}`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// trellis cycle — time-boxed intent container (ADR 0026 d2)
// ---------------------------------------------------------------------------

function cycleSlugId(input: string): string {
  const raw = input.startsWith('cycle:') ? input.slice(6) : input;
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `cycle:${slug}`;
}

function printCycleList(rows: any[], opts: any): void {
  if (opts.json) {
    console.log(JSON.stringify({ cycles: rows }, null, 2));
    return;
  }
  if (rows.length === 0) {
    console.log(
      chalk.dim('No cycles. Create one: trellis cycle create <alias> --target YYYY-MM-DD'),
    );
    return;
  }
  for (const c of rows) {
    console.log(
      `${chalk.cyan(c.id)}  ${chalk.dim(String(c.targetDate ?? ''))}  ${c.status ?? ''}  ${c.alias ?? ''}`,
    );
  }
}

const cycleCmd = program
  .command('cycle')
  .description('Time-boxed intent containers — a target date on the container, not the issue (ADR 0026)');

cycleCmd
  .command('create')
  .description('Create a cycle')
  .argument('<alias>', 'Cycle alias (becomes cycle:<slug>)')
  .requiredOption('-d, --target <date>', 'Target date (deadline lives on the container)')
  .option('--json', 'Emit machine-readable JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (alias: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    const id = cycleSlugId(alias);
    const attrs: Record<string, any> = {
      alias,
      targetDate: opts.target,
      status: 'open',
      createdAt: new Date().toISOString(),
    };
    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode === 'vcs' && engine) await engine.createStoreEntity(id, 'Cycle', attrs);
      else await kernel!.createEntity(id, 'Cycle', attrs);
      if (opts.json) {
        console.log(JSON.stringify({ id, ...attrs }));
        return;
      }
      console.log(`${chalk.green('✓')} ${chalk.bold(id)}  ${chalk.dim(`target ${opts.target}`)}`);
    });
  });

cycleCmd
  .command('list')
  .description('List cycles')
  .option('--json', 'Emit machine-readable JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      const recs =
        mode === 'vcs' && engine
          ? engine.listStoreEntities('Cycle')
          : kernel!.listEntities('Cycle');
      printCycleList(recs.map((r: any) => ({ id: r.id, ...cycleAttrs(r) })), opts);
    });
  });

cycleCmd
  .command('show')
  .description('Show a cycle and its member issues')
  .argument('<id>', 'Cycle ID (cycle:<slug> or bare slug)')
  .option('--json', 'Emit machine-readable JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (idArg: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    const id = cycleSlugId(idArg);
    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode !== 'vcs' || !engine) {
        console.error(chalk.red('cycle requires a Trellis VCS repo'));
        process.exit(1);
      }
      const rec = engine.getStoreEntity(id);
      if (!rec) {
        console.error(chalk.red(`Cycle not found: ${id}`));
        process.exit(1);
      }
      const members = engine.getEavStore().getLinksByEntityAndAttribute(id, 'includes');
      const a = cycleAttrs(rec);
      if (opts.json) {
        console.log(JSON.stringify({ id, ...a, members }, null, 2));
        return;
      }
      console.log(chalk.bold(id));
      console.log(`  ${chalk.dim('alias:')}  ${a.alias ?? ''}`);
      console.log(`  ${chalk.dim('target:')} ${a.targetDate ?? ''}`);
      console.log(`  ${chalk.dim('status:')} ${a.status ?? ''}`);
      console.log(chalk.bold(`\nMembers (${members.length})`));
      for (const m of members as any[]) {
        const target = String(m.e2 ?? '');
        const issue = target.startsWith('issue:') ? engine.getIssue(target.slice(6)) : null;
        console.log(`  ${chalk.cyan(target)}  ${issue?.title ?? ''}`);
      }
    });
  });

cycleCmd
  .command('add')
  .description('Add issue(s) to a cycle (membership is a link)')
  .argument('<cycle>', 'Cycle ID')
  .argument('<issues...>', 'Issue IDs (e.g. TRL-1)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (cycleArg: any, issues: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    const id = cycleSlugId(cycleArg);
    const list = Array.isArray(issues) ? issues : [issues];
    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode !== 'vcs' || !engine) {
        console.error(chalk.red('cycle requires a Trellis VCS repo'));
        process.exit(1);
      }
      for (const issue of list) {
        const target = String(issue).startsWith('issue:')
          ? String(issue)
          : issueEntityId(String(issue));
        await engine.addStoreLink(id, 'includes', target);
        console.log(`${chalk.green('✓')} ${chalk.bold(id)} —[includes]→ ${chalk.bold(target)}`);
      }
    });
  });

cycleCmd
  .command('close')
  .description('Close a cycle')
  .argument('<id>', 'Cycle ID')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (idArg: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    const id = cycleSlugId(idArg);
    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode === 'vcs' && engine) {
        await engine.updateStoreEntity(id, {
          status: 'closed',
          closedAt: new Date().toISOString(),
        });
      } else {
        await kernel!.createEntity(id, 'Cycle', { status: 'closed' });
      }
      console.log(`${chalk.green('✓')} closed ${chalk.bold(id)}`);
    });
  });

// Bare `trellis cycle` lists.
cycleCmd.action(async (opts: any) => {
  const rootPath = resolveRepoRoot(opts?.path ?? '.');
  await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
    const recs =
      mode === 'vcs' && engine
        ? engine.listStoreEntities('Cycle')
        : kernel!.listEntities('Cycle');
    printCycleList(recs.map((r: any) => ({ id: r.id, ...cycleAttrs(r) })), opts ?? {});
  });
});

// ---------------------------------------------------------------------------
// trellis fact
// ---------------------------------------------------------------------------

const factCmd = program
  .command('fact')
  .description('Add or remove individual facts on entities');

factCmd
  .command('add')
  .description('Add a fact to an entity')
  .argument('<entity>', 'Entity ID')
  .argument('<attribute>', 'Attribute name')
  .argument('<value>', 'Value')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (entity: any, attribute: any, value: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    let val: any = value;
    if (val === 'true') val = true;
    else if (val === 'false') val = false;
    else if (!isNaN(Number(val)) && val !== '') val = Number(val);

    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode === 'vcs' && engine) {
        await engine.addStoreFact(entity, attribute, val);
      } else {
        await kernel!.addFact(entity, attribute, val);
      }
      console.log(
        chalk.green(
          `✓ Added fact: ${chalk.bold(entity)}.${attribute} = ${val}`,
        ),
      );
    });
  });

factCmd
  .command('remove')
  .description('Remove a fact from an entity')
  .argument('<entity>', 'Entity ID')
  .argument('<attribute>', 'Attribute name')
  .argument('<value>', 'Value to remove')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (entity: any, attribute: any, value: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);
    let val: any = value;
    if (val === 'true') val = true;
    else if (val === 'false') val = false;
    else if (!isNaN(Number(val)) && val !== '') val = Number(val);

    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode === 'vcs' && engine) {
        await engine.removeStoreFact(entity, attribute, val);
      } else {
        await kernel!.removeFact(entity, attribute, val);
      }
      console.log(
        chalk.green(
          `✓ Removed fact: ${chalk.bold(entity)}.${attribute} = ${val}`,
        ),
      );
    });
  });

factCmd
  .command('query')
  .description('Query facts by entity or attribute')
  .option('-e, --entity <id>', 'Filter by entity ID')
  .option('-a, --attribute <attr>', 'Filter by attribute')
  .option('--json', 'Output as JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);

    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      const store =
        mode === 'vcs' && engine ? engine.getEavStore() : kernel!.getStore();
      let facts;

      if (opts.entity) {
        facts = store.getFactsByEntity(opts.entity);
      } else if (opts.attribute) {
        facts = store.getFactsByAttribute(opts.attribute);
      } else {
        facts = store.getAllFacts();
      }

      console.log(
        formatFactList(facts, { json: opts.json, style: chalk }).join('\n'),
      );
    });
  });

// ---------------------------------------------------------------------------
// trellis rule — Datalog rules stored as graph entities (ADR 0047 §2)
// ---------------------------------------------------------------------------

const ruleCmd = program
  .command('rule')
  .description('Datalog rules stored in the graph (used by every query)');

/** Rule entities in a store, with parse status. */
function listRuleEntities(store: EAVStore) {
  const last = (id: string, a: string) => {
    const fs = store.getFactsByEntity(id).filter((f) => f.a === a);
    return fs.length ? fs[fs.length - 1]!.v : undefined;
  };
  return store.getFactsByValue('type', RULE_TYPE).map((f) => {
    const source = String(last(f.e, 'source') ?? '');
    let name: string | undefined;
    let error: string | undefined;
    try { name = parseRule(source).name; } catch (err) { error = err instanceof Error ? err.message : String(err); }
    return { id: f.e, name, source, enabled: last(f.e, 'enabled') !== false, description: last(f.e, 'description'), error };
  });
}

/** Errors a changed program would introduce (same checks as the kernel's rule middleware). */
function ruleProgramErrors(store: EAVStore, change: { drop?: string; add?: DatalogRule }): string[] {
  const current = loadStoreRules(store).rules;
  const before = new Set(validateRules(current.map((r) => r.rule)));
  const next = current.filter((r) => r.entityId !== change.drop).map((r) => r.rule);
  if (change.add) next.push(change.add);
  return validateRules(next).filter((e) => !before.has(e));
}

ruleCmd
  .command('list')
  .description('List stored rules')
  .option('--json', 'Output as JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts: any) => {
    await withGraphStore(resolveRepoRoot(opts.path), async ({ mode, engine, kernel }) => {
      const rules = listRuleEntities(mode === 'vcs' && engine ? engine.getEavStore() : kernel!.getStore());
      if (opts.json) return console.log(JSON.stringify(rules, null, 2));
      if (!rules.length) return console.log(chalk.dim('No rules. Add one: trellis rule add \'reach(?x, ?y) :- (?x "next" ?y)\''));
      for (const r of rules) {
        const state = r.error ? chalk.red('invalid') : r.enabled ? chalk.green('on') : chalk.dim('off');
        console.log(`  ${state.padEnd(16)} ${chalk.bold(r.id)}  ${r.source}${r.error ? chalk.red(`  — ${r.error}`) : ''}`);
      }
    });
  });

ruleCmd
  .command('add')
  .description('Add a rule clause (EQL-S rule text); validated before it is written')
  .argument('<source>', 'e.g. \'reach(?x, ?y) :- (?x "next" ?z), reach(?z, ?y)\'')
  .option('--id <id>', 'Entity id (default rule:<name>, rule:<name>-2, …)')
  .option('-d, --description <text>', 'What the rule means')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (source: string, opts: any) => {
    let rule: DatalogRule;
    try { rule = parseRule(source); } catch (err) {
      console.error(chalk.red(`Rule does not parse: ${err instanceof Error ? err.message : String(err)}`));
      process.exit(1);
    }
    await withGraphStore(resolveRepoRoot(opts.path), async ({ mode, engine, kernel }) => {
      const store = mode === 'vcs' && engine ? engine.getEavStore() : kernel!.getStore();
      const errors = ruleProgramErrors(store, { add: rule });
      if (errors.length) {
        console.error(chalk.red(`Invalid rule: ${errors.join('; ')}`));
        process.exit(1);
      }
      let id = opts.id as string | undefined;
      if (!id) {
        id = `rule:${rule.name}`;
        for (let n = 2; store.getFactsByEntity(id).length; n++) id = `rule:${rule.name}-${n}`;
      }
      const attrs: Record<string, Atom> = { source };
      if (opts.description) attrs.description = String(opts.description);
      if (mode === 'vcs' && engine) await engine.createStoreEntity(id, RULE_TYPE, attrs);
      else await kernel!.createEntity(id, RULE_TYPE, attrs);
      console.log(chalk.green(`✓ Rule ${chalk.bold(id)}: ${source}`));
    });
  });

ruleCmd
  .command('rm')
  .description('Delete a stored rule clause')
  .argument('<id>', 'Rule entity id')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (id: string, opts: any) => {
    await withGraphStore(resolveRepoRoot(opts.path), async ({ mode, engine, kernel }) => {
      const store = mode === 'vcs' && engine ? engine.getEavStore() : kernel!.getStore();
      if (!store.getFactsByEntity(id).some((f) => f.a === 'type' && f.v === RULE_TYPE)) {
        console.error(chalk.red(`No rule ${id}`));
        process.exit(1);
      }
      if (mode === 'vcs' && engine) await engine.deleteStoreEntity(id);
      else await kernel!.deleteEntity(id);
      console.log(chalk.green(`✓ Removed rule ${chalk.bold(id)}`));
    });
  });

for (const [verb, enabled] of [['enable', true], ['disable', false]] as const) {
  ruleCmd
    .command(verb)
    .description(`${enabled ? 'Enable' : 'Disable'} a stored rule clause`)
    .argument('<id>', 'Rule entity id')
    .option('-p, --path <path>', 'Repository path', '.')
    .action(async (id: string, opts: any) => {
      await withGraphStore(resolveRepoRoot(opts.path), async ({ mode, engine, kernel }) => {
        const store = mode === 'vcs' && engine ? engine.getEavStore() : kernel!.getStore();
        const found = listRuleEntities(store).find((r) => r.id === id);
        if (!found) {
          console.error(chalk.red(`No rule ${id}`));
          process.exit(1);
        }
        if (enabled && !found.error) {
          const errors = ruleProgramErrors(store, { drop: id, add: parseRule(found.source) });
          if (errors.length) {
            console.error(chalk.red(`Can't enable: ${errors.join('; ')}`));
            process.exit(1);
          }
        }
        if (mode === 'vcs' && engine) await engine.updateStoreEntity(id, { enabled });
        else await kernel!.updateEntity(id, { enabled });
        console.log(chalk.green(`✓ ${enabled ? 'Enabled' : 'Disabled'} ${chalk.bold(id)}`));
      });
    });
}

// ---------------------------------------------------------------------------
// trellis link
// ---------------------------------------------------------------------------

const linkCmd = program
  .command('link')
  .description('Add or remove links between entities');

linkCmd
  .command('add')
  .description('Add a link between two entities')
  .argument('<source>', 'Source entity ID')
  .argument('<attribute>', 'Relationship attribute')
  .argument('<target>', 'Target entity ID')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (source: any, attribute: any, target: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);

    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode === 'vcs' && engine) {
        await engine.addStoreLink(source, attribute, target);
      } else {
        await kernel!.addLink(source, attribute, target);
      }
      console.log(
        chalk.green(
          `✓ Link: ${chalk.bold(source)} —[${attribute}]→ ${chalk.bold(target)}`,
        ),
      );
    });
  });

linkCmd
  .command('remove')
  .description('Remove a link between two entities')
  .argument('<source>', 'Source entity ID')
  .argument('<attribute>', 'Relationship attribute')
  .argument('<target>', 'Target entity ID')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (source: any, attribute: any, target: any, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);

    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      if (mode === 'vcs' && engine) {
        await engine.removeStoreLink(source, attribute, target);
      } else {
        await kernel!.removeLink(source, attribute, target);
      }
      console.log(
        chalk.green(
          `✓ Removed: ${chalk.bold(source)} —[${attribute}]→ ${chalk.bold(target)}`,
        ),
      );
    });
  });

linkCmd
  .command('query')
  .description('Query links for an entity')
  .option('-e, --entity <id>', 'Entity ID')
  .option('-a, --attribute <attr>', 'Relationship attribute')
  .option('--json', 'Output as JSON')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);

    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      const store =
        mode === 'vcs' && engine ? engine.getEavStore() : kernel!.getStore();
      let links;

      if (opts.entity && opts.attribute) {
        links = store.getLinksByEntityAndAttribute(opts.entity, opts.attribute);
      } else if (opts.entity) {
        links = store.getLinksByEntity(opts.entity);
      } else if (opts.attribute) {
        links = store.getLinksByAttribute(opts.attribute);
      } else {
        links = store.getAllLinks();
      }

      console.log(
        formatLinkList(links, { json: opts.json, style: chalk }).join('\n'),
      );
    });
  });

// ---------------------------------------------------------------------------
// trellis examples
// ---------------------------------------------------------------------------

program
  .command('examples')
  .description('Print example CLI commands and TQL queries for this repo')
  .option('-p, --path <path>', 'Repository path', '.')
  .option('--json', 'Output as JSON')
  .action(async (opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    const examples = buildRepoExamples({
      issues: engine.listIssues(),
      milestones: engine.listMilestones(),
      branches: engine.listBranches(),
      files: engine.trackedFiles(),
    });

    if (opts.json) {
      console.log(JSON.stringify(examples, null, 2));
      return;
    }

    console.log(chalk.bold('Example commands for this repo\n'));
    for (const section of examples.sections) {
      console.log(chalk.cyan(section.title));
      for (const cmd of section.commands) {
        console.log(`  ${chalk.dim('$')} ${cmd}`);
      }
      console.log();
    }

    console.log(chalk.cyan('TQL queries'));
    console.log(
      chalk.dim(
        '  (quote the whole query; double-quote string literals: trellis query \'find ?e where type = "Issue"\')\n',
      ),
    );
    for (const cmd of examples.eql) {
      console.log(`  ${chalk.dim('$')} ${cmd}`);
    }
  });

// ---------------------------------------------------------------------------
// trellis query
// ---------------------------------------------------------------------------

program
  .command('query')
  .description('Execute a TQL query against the graph')
  .argument(
    '<query...>',
    'TQL query string (or "find ?e where attr = value" shorthand). Quote the whole thing: trellis query \'find ?e where type = "Issue"\'',
  )
  .option('-p, --path <path>', 'Repository path', '.')
  .option('--json', 'Output as JSON')
  .action(async (queryArgs: string[], opts: any) => {
    const queryStr = queryArgs.join(' ');
    const rootPath = resolveRepoRoot(opts.path);

    await withGraphStore(rootPath, async ({ mode, engine, kernel }) => {
      const store =
        mode === 'vcs' && engine ? engine.getEavStore() : kernel!.getStore();
      const queryEngine = new QueryEngine(store);

      let q;
      try {
        q = parseSimple(queryStr);
      } catch {
        try {
          q = parseQuery(queryStr);
        } catch (e: any) {
          console.error(chalk.red(`Parse error: ${e.message}`));
          process.exit(1);
          return;
        }
      }

      const result = queryEngine.execute(q!);
      console.log(
        formatQueryResult(result, { json: opts.json, style: chalk }).join('\n'),
      );
    });
  });

// ---------------------------------------------------------------------------
// trellis repl
// ---------------------------------------------------------------------------

program
  .command('repl')
  .description('Interactive TQL query shell')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);

    let store: any;
    let engine: QueryEngine;
    let closeStore: () => void = () => { };

    if (TrellisVcsEngine.isRepo(rootPath)) {
      const vcsEngine = new TrellisVcsEngine({
        rootPath,
        provenance: PROVENANCE.cli,
      });
      vcsEngine.open();
      store = vcsEngine.getEavStore();
    } else {
      const kernel = await bootKernel(rootPath);
      store = kernel.getStore();
      closeStore = () => kernel.close();
    }
    engine = new QueryEngine(store);

    console.log(chalk.cyan.bold('Trellis TQL REPL'));
    console.log(
      chalk.dim('Type TQL queries or "find ?e where attr = value" shorthand.'),
    );
    console.log(chalk.dim('Type .exit to quit, .help for help.\n'));

    const readline = await import('readline');
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: chalk.green('tql> '),
    });

    rl.prompt();

    rl.on('line', (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) {
        rl.prompt();
        return;
      }

      if (trimmed === '.exit' || trimmed === '.quit') {
        closeStore();
        rl.close();
        return;
      }

      if (trimmed === '.help') {
        console.log(`
${chalk.bold('TQL Query Syntax:')}
  ${chalk.cyan('SELECT')} ?var1 ?var2 ${chalk.cyan('WHERE')} { patterns } [${chalk.cyan('FILTER')} ...] [${chalk.cyan('ORDER BY')} ...] [${chalk.cyan('LIMIT')} n]

${chalk.bold('Pattern types:')}
  ${chalk.yellow('[?e "attr" "value"]')}     Fact pattern (entity, attribute, value)
  ${chalk.yellow('(?src "rel" ?tgt)')}       Link pattern (source, relationship, target)
  ${chalk.yellow('NOT [?e "attr" ?v]')}      Negation
  ${chalk.yellow('OR { ... } { ... }')}      Disjunction

${chalk.bold('Shorthand:')}
  ${chalk.yellow('find ?e where type = "Project"')}

${chalk.bold('Commands:')}
  .exit / .quit   Exit the REPL
  .stats          Show store statistics
  .help           Show this help
`);
        rl.prompt();
        return;
      }

      if (trimmed === '.stats') {
        const facts = store.getAllFacts();
        const links = store.getAllLinks();
        const types = new Set(
          facts.filter((f: any) => f.a === 'type').map((f: any) => f.v),
        );
        console.log(`  Facts: ${facts.length}`);
        console.log(`  Links: ${links.length}`);
        console.log(`  Entity types: ${[...types].join(', ') || '(none)'}`);
        rl.prompt();
        return;
      }

      try {
        let q;
        try {
          q = parseSimple(trimmed);
        } catch {
          q = parseQuery(trimmed);
        }

        const result = engine.execute(q);

        if (result.count === 0) {
          console.log(chalk.dim('No results.'));
        } else {
          const cols = Object.keys(result.bindings[0]);
          console.log(chalk.bold(cols.map((c) => `?${c}`).join('\t')));
          for (const row of result.bindings) {
            console.log(cols.map((c) => String(row[c] ?? '')).join('\t'));
          }
          console.log(
            chalk.dim(
              `${result.count} result(s) in ${result.executionTime.toFixed(1)}ms`,
            ),
          );
        }
      } catch (e: any) {
        console.error(chalk.red(`Error: ${e.message}`));
      }

      rl.prompt();
    });

    rl.on('close', () => {
      closeStore();
      console.log(chalk.dim('Goodbye.'));
    });
  });

// ---------------------------------------------------------------------------
// trellis ontology
// ---------------------------------------------------------------------------

const ontologyCmd = program
  .command('ontology')
  .description('Manage and inspect ontology schemas');

ontologyCmd
  .command('list')
  .description('List all registered ontologies (built-in + custom)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action((opts: { path: string }) => {
    const rootPath = resolveRepoRoot(opts.path);
    const registry = createOntologyRegistry(rootPath);

    const schemas = registry.list();
    if (schemas.length === 0) {
      console.log(chalk.dim('No ontologies registered.'));
      return;
    }

    console.log(chalk.bold(`Ontologies (${schemas.length})\n`));
    for (const s of schemas) {
      console.log(`  ${chalk.cyan(s.id)} ${chalk.dim(`v${s.version}`)}`);
      console.log(
        `    ${s.name}${s.description ? ` — ${chalk.dim(s.description)}` : ''}`,
      );
      console.log(`    Entities: ${s.entities.map((e) => e.name).join(', ')}`);
      console.log(
        `    Relations: ${s.relations.map((r) => r.name).join(', ')}`,
      );
      console.log();
    }
  });

ontologyCmd
  .command('inspect')
  .description('Inspect a specific ontology or entity type')
  .option('-p, --path <path>', 'Repository path', '.')
  .argument(
    '<name>',
    'Ontology ID (e.g. "trellis:project") or entity type name (e.g. "Project")',
  )
  .action((name: string, opts: { path: string }) => {
    const rootPath = resolveRepoRoot(opts.path);
    const registry = createOntologyRegistry(rootPath);

    // Try as ontology ID first
    const schema = registry.get(name);
    if (schema) {
      console.log(
        chalk.bold(
          `${schema.name} ${chalk.dim(`(${schema.id} v${schema.version})`)}`,
        ),
      );
      if (schema.description) console.log(chalk.dim(schema.description));
      console.log();

      console.log(chalk.bold('Entity Types:'));
      for (const e of schema.entities) {
        console.log(
          `\n  ${chalk.cyan.bold(e.name)}${e.abstract ? chalk.dim(' (abstract)') : ''}${e.extends ? chalk.dim(` extends ${e.extends}`) : ''}`,
        );
        if (e.description) console.log(`  ${chalk.dim(e.description)}`);
        for (const a of e.attributes) {
          const flags = [
            a.required ? chalk.red('required') : null,
            a.enum ? `enum[${a.enum.join('|')}]` : null,
            a.default !== undefined ? `default=${a.default}` : null,
          ]
            .filter(Boolean)
            .join(', ');
          console.log(
            `    ${chalk.yellow(a.name)}: ${a.type}${flags ? ` (${flags})` : ''}`,
          );
        }
      }

      if (schema.relations.length > 0) {
        console.log(chalk.bold('\nRelations:'));
        for (const r of schema.relations) {
          console.log(
            `  ${chalk.yellow(r.name)}: ${r.sourceTypes.join('|')} → ${r.targetTypes.join('|')}${r.cardinality ? ` [${r.cardinality}]` : ''}`,
          );
        }
      }
      return;
    }

    // Try as entity type name
    const def = registry.getEntityDef(name);
    if (def) {
      const ontId = registry.getEntityOntology(name);
      console.log(chalk.bold(`${def.name}`) + chalk.dim(` (from ${ontId})`));
      if (def.description) console.log(chalk.dim(def.description));
      if (def.abstract)
        console.log(chalk.dim('(abstract — cannot be instantiated)'));
      if (def.extends) console.log(chalk.dim(`extends ${def.extends}`));

      console.log(chalk.bold('\nAttributes:'));
      for (const a of def.attributes) {
        const flags = [
          a.required ? chalk.red('required') : null,
          a.enum ? `enum[${a.enum.join('|')}]` : null,
          a.default !== undefined ? `default=${a.default}` : null,
        ]
          .filter(Boolean)
          .join(', ');
        console.log(
          `  ${chalk.yellow(a.name)}: ${a.type}${flags ? ` (${flags})` : ''}`,
        );
        if (a.description) console.log(`    ${chalk.dim(a.description)}`);
      }

      const rels = registry.getRelationsForType(name);
      if (rels.length > 0) {
        console.log(chalk.bold('\nRelations:'));
        for (const r of rels) {
          const dir = r.sourceTypes.includes(name) ? '→' : '←';
          console.log(
            `  ${chalk.yellow(r.name)} ${dir} ${r.sourceTypes.includes(name) ? r.targetTypes.join('|') : r.sourceTypes.join('|')}`,
          );
        }
      }
      return;
    }

    console.error(chalk.red(`Unknown ontology or entity type: "${name}"`));
    console.log(
      chalk.dim(
        'Available ontologies: ' +
        registry
          .list()
          .map((s) => s.id)
          .join(', '),
      ),
    );
    console.log(
      chalk.dim('Available types: ' + registry.listEntityTypes().join(', ')),
    );
  });

ontologyCmd
  .command('validate')
  .description(
    'Validate all entities in the graph against registered ontologies',
  )
  .option('-p, --path <path>', 'Repository path', '.')
  .option('--strict', 'Treat unknown types as errors')
  .action(async (opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);

    const kernel = await bootKernel(rootPath);
    try {
      const registry = createOntologyRegistry(rootPath);

      const store = kernel.getStore();
      const result = validateStore(store, registry);

      if (result.errors.length > 0) {
        console.log(chalk.red.bold(`✗ ${result.errors.length} error(s):\n`));
        for (const err of result.errors) {
          console.log(
            `  ${chalk.red('ERROR')} ${chalk.bold(err.entityId)} (${err.entityType}) → ${err.field}: ${err.message}`,
          );
        }
      }

      if (result.warnings.length > 0) {
        console.log(
          chalk.yellow.bold(`\n⚠ ${result.warnings.length} warning(s):\n`),
        );
        for (const w of result.warnings) {
          console.log(
            `  ${chalk.yellow('WARN')}  ${chalk.bold(w.entityId)} (${w.entityType}) → ${w.field}: ${w.message}`,
          );
        }
      }

      if (result.valid && result.warnings.length === 0) {
        console.log(chalk.green('✓ All entities pass ontology validation.'));
      } else if (result.valid) {
        console.log(chalk.green('\n✓ Valid (with warnings).'));
      } else {
        console.log(chalk.red('\n✗ Validation failed.'));
      }
    } finally {
      kernel.close();
    }
  });

// ---------------------------------------------------------------------------
// trellis ask
// ---------------------------------------------------------------------------

program
  .command('ask')
  .description('Natural language search over the graph (semantic search)')
  .argument('<question>', 'Natural language query')
  .option('-p, --path <path>', 'Repository path', '.')
  .option('-n, --limit <n>', 'Max results', '5')
  .option('--json', 'Output as JSON')
  .option('--rag', 'Output as RAG context (for LLM consumption)')
  .action(async (question: string, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);

    const dbPath = join(rootPath, '.trellis', 'embeddings.db');
    const vectorStore = await VectorStore.create(dbPath);

    try {
      const limit = parseInt(opts.limit, 10) || 5;

      if (opts.rag) {
        const ctx = await buildRAGContext(question, vectorStore, embed, {
          maxChunks: limit,
        });

        if (opts.json) {
          console.log(JSON.stringify(ctx, null, 2));
        } else {
          console.log(chalk.bold.cyan('RAG Context'));
          console.log(chalk.dim(`Query: ${ctx.query}`));
          console.log(
            chalk.dim(
              `Chunks: ${ctx.chunks.length} | ~${ctx.estimatedTokens} tokens\n`,
            ),
          );
          for (const c of ctx.chunks) {
            console.log(
              chalk.yellow(
                `[${c.score.toFixed(3)}] ${c.entityId} (${c.chunkType})`,
              ),
            );
            console.log(c.content);
            console.log();
          }
        }
      } else {
        const queryVector = await embed(question);
        const results = vectorStore.search(queryVector, { limit });

        if (opts.json) {
          console.log(
            JSON.stringify(
              results.map((r) => ({
                score: r.score,
                entityId: r.chunk.entityId,
                chunkType: r.chunk.chunkType,
                content: r.chunk.content,
              })),
              null,
              2,
            ),
          );
        } else {
          if (results.length === 0) {
            console.log(
              chalk.dim(
                'No results. Run `trellis reindex` first to build the embedding index.',
              ),
            );
          } else {
            console.log(chalk.bold(`Results for: "${question}"\n`));
            for (const r of results) {
              const score = chalk.dim(`[${r.score.toFixed(3)}]`);
              const entity = chalk.cyan(r.chunk.entityId);
              const type = chalk.dim(`(${r.chunk.chunkType})`);
              console.log(`${score} ${entity} ${type}`);
              const preview =
                r.chunk.content.length > 200
                  ? r.chunk.content.slice(0, 200) + '…'
                  : r.chunk.content;
              console.log(`  ${preview}\n`);
            }
          }
        }
      }
    } catch (err: any) {
      if (err.message?.includes('No transformers')) {
        console.error(chalk.red('Embedding model not available.'));
        console.error(chalk.dim('Install: bun add @huggingface/transformers'));
      } else {
        console.error(chalk.red(`Error: ${err.message}`));
      }
    } finally {
      vectorStore.close();
    }
  });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatOpKind(kind: string): string {
  const kindMap: Record<string, string> = {
    'vcs:fileAdd': chalk.green('+add'),
    'vcs:fileModify': chalk.yellow('~mod'),
    'vcs:fileDelete': chalk.red('-del'),
    'vcs:fileRename': chalk.blue('→ren'),
    'vcs:branchCreate': chalk.magenta('⊕branch'),
    'vcs:branchAdvance': chalk.magenta('→branch'),
    'vcs:milestoneCreate': chalk.cyan('★milestone'),
    'vcs:checkpointCreate': chalk.dim('●checkpoint'),
  };
  return kindMap[kind] ?? chalk.dim(kind);
}

// Commands taking a bare `[action]` used to fall through to their read path when
// the verb was not recognized, so a typo silently ran a different operation. An
// unknown verb is an error; omitting the action still takes the documented
// default.
function requireKnownAction(
  action: string | undefined,
  known: readonly string[],
): void {
  if (!action || known.includes(action)) return;
  console.error(
    chalk.red(
      `Unknown action: '${action}' (expected ${known
        .map((a) => `"${a}"`)
        .join(', ')})`,
    ),
  );
  process.exit(1);
}

function formatRelativeTime(iso: string): string {
  const now = Date.now();
  const then = new Date(iso).getTime();
  const diff = now - then;

  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

// ---------------------------------------------------------------------------
// trellis db — Application database surface
// ---------------------------------------------------------------------------

const db = program
  .command('db')
  .description('Trellis DB — use Trellis as an application database');

// trellis db init
db.command('init')
  .description('Initialize a new Trellis DB in the current directory')
  .option('-p, --path <path>', 'Database directory', '.trellis-db')
  .option('--port <port>', 'Server port', '3000')
  .option('--key <key>', 'API key (auto-generated if omitted)')
  .option('--jwt-secret <secret>', 'JWT secret (auto-generated if omitted)')
  .option('--multi-tenant', 'Enable multi-tenancy (separate SQLite per tenant)')
  .action(async (opts) => {
    const { writeConfig, defaultLocalConfig, hasConfig, configPath } =
      await import('../client/config.js');
    const { resolve } = await import('path');

    if (hasConfig('.')) {
      console.log(
        chalk.yellow(
          `Already initialized (${configPath('.')}). Use \`trellis db serve\` to start.`,
        ),
      );
      return;
    }

    const dbPath = resolve(opts.path);
    const apiKey = opts.key ?? `spk_${crypto.randomUUID().replace(/-/g, '')}`;
    const jwtSecret =
      opts.jwtSecret ?? `jws_${crypto.randomUUID().replace(/-/g, '')}`;

    writeConfig(
      defaultLocalConfig(dbPath, {
        port: parseInt(opts.port),
        apiKey,
        jwtSecret,
        multiTenant: !!opts.multiTenant,
      }),
      '.',
    );

    console.log(chalk.green('✓ Trellis DB initialized'));
    console.log(chalk.dim(`  Config:     .trellis-db.json`));
    console.log(chalk.dim(`  DB path:    ${dbPath}`));
    console.log(chalk.dim(`  API key:    ${apiKey}`));
    console.log(chalk.dim(`  Port:       ${opts.port}`));
    console.log('');
    console.log(chalk.bold('Next steps:'));
    console.log(
      `  ${chalk.cyan('trellis db serve')}          Start the local HTTP server`,
    );
    console.log(
      `  ${chalk.cyan('trellis deploy --name <n>')}       Deploy room node to Sprites`,
    );
  });
// trellis db serve
db.command('serve')
  .description('Start the Trellis DB HTTP + WebSocket server')
  .option('-p, --port <port>', 'Override port from config')
  .option('--host <host>', 'Interface to bind (default: all interfaces)')
  .option('--config-dir <dir>', 'Directory containing .trellis-db.json', '.')
  .action(async (opts) => {
    const { readConfig } = await import('../client/config.js');
    const { TenantPool } = await import('../server/tenancy.js');
    const { startServer } = await import('../server/server.js');

    const config = readConfig(opts.configDir);
    if (!config) {
      console.error(
        chalk.red('No .trellis-db.json found. Run `trellis db init` first.'),
      );
      process.exit(1);
    }
    if (!config.dbPath) {
      console.error(
        chalk.red('Config is missing dbPath. Re-run `trellis db init`.'),
      );
      process.exit(1);
    }

    const port = opts.port ? parseInt(opts.port) : (config.port ?? 3000);
    const { DEFAULT_TENANT, resolvePoolBackendFromEnv } =
      await import('../server/tenancy.js');
    const backendOpts = resolvePoolBackendFromEnv();
    const pool = new TenantPool(
      config.dbPath,
      backendOpts ? { backend: backendOpts } : undefined,
    );
    await pool.preload(DEFAULT_TENANT);
    const { startServerCrossRuntime } = await import('../server/server.js');
    // ADR 0013 — mount /rt so joinPresence({ relayUrl }) works in local dev
    // (cross-browser). Cross-tab still works via BroadcastChannel without this.
    const server = await startServerCrossRuntime({
      port,
      host: opts.host,
      config,
      pool,
      presenceRelay: true,
    });

    console.log(chalk.green(`✓ Trellis DB running`));
    console.log(chalk.dim(`  URL:  http://localhost:${port}`));
    console.log(chalk.dim(`  RT:   ws://localhost:${port}/rt`));
    console.log(chalk.dim(`  MCP:  http://localhost:${port}/mcp`));
    console.log(chalk.dim(`  Gateway:  http://localhost:${port}/gateway/mcp`));
    console.log(chalk.dim(`  Docs: GET http://localhost:${port}/health`));
    if (config.apiKey) {
      // Under a service manager stdout goes to a persistent log, so only show
      // the key to someone at a terminal.
      console.log(
        chalk.dim(
          process.stdout.isTTY
            ? `  Key:  ${config.apiKey}`
            : `  Key:  hidden (stdout is not a terminal)`,
        ),
      );
    }
  });

// trellis db create
db.command('create <type> [json]')
  .description('Create an entity (json can be a JSON string or @file.json)')
  .option('--config-dir <dir>', 'Config directory', '.')
  .option('--tenant <id>', 'Tenant ID')
  .action(async (type, jsonArg, opts) => {
    const { TrellisDb } = await import('../client/sdk.js');
    const db = await TrellisDb.fromConfig(opts.configDir);

    let attributes: Record<string, unknown> = {};
    if (jsonArg) {
      const { readFileSync } = await import('fs');
      const raw = jsonArg.startsWith('@')
        ? readFileSync(jsonArg.slice(1), 'utf8')
        : jsonArg;
      attributes = JSON.parse(raw);
    }

    const id = await db.create(type, attributes);
    console.log(chalk.green(`✓ Created: ${chalk.bold(id)}`));
    db.close();
  });

// trellis db read
db.command('read <id>')
  .description('Read an entity by ID')
  .option('--config-dir <dir>', 'Config directory', '.')
  .action(async (id, opts) => {
    const { TrellisDb } = await import('../client/sdk.js');
    const db = await TrellisDb.fromConfig(opts.configDir);
    const entity = await db.read(id);
    if (!entity) {
      console.error(chalk.red(`Not found: ${id}`));
      process.exit(1);
    }
    console.log(JSON.stringify(entity, null, 2));
    db.close();
  });

// trellis db update
db.command('update <id> <json>')
  .description('Update entity attributes (JSON string or @file.json)')
  .option('--config-dir <dir>', 'Config directory', '.')
  .action(async (id, jsonArg, opts) => {
    const { TrellisDb } = await import('../client/sdk.js');
    const db = await TrellisDb.fromConfig(opts.configDir);
    const { readFileSync } = await import('fs');
    const raw = jsonArg.startsWith('@')
      ? readFileSync(jsonArg.slice(1), 'utf8')
      : jsonArg;
    await db.update(id, JSON.parse(raw));
    console.log(chalk.green(`✓ Updated: ${chalk.bold(id)}`));
    db.close();
  });

// trellis db delete
db.command('delete <id>')
  .description('Delete an entity by ID')
  .option('--config-dir <dir>', 'Config directory', '.')
  .action(async (id, opts) => {
    const { TrellisDb } = await import('../client/sdk.js');
    const db = await TrellisDb.fromConfig(opts.configDir);
    await db.delete(id);
    console.log(chalk.green(`✓ Deleted: ${chalk.bold(id)}`));
    db.close();
  });

// trellis db list
db.command('list')
  .description('List entities')
  .option('--type <type>', 'Filter by entity type')
  .option('--limit <n>', 'Max results', '50')
  .option('--offset <n>', 'Offset', '0')
  .option('--config-dir <dir>', 'Config directory', '.')
  .action(async (opts) => {
    const { TrellisDb } = await import('../client/sdk.js');
    const db = await TrellisDb.fromConfig(opts.configDir);
    const result = await db.list(opts.type, {
      limit: parseInt(opts.limit),
      offset: parseInt(opts.offset),
    });
    console.log(JSON.stringify(result, null, 2));
    db.close();
  });

// trellis db query
db.command('query <eql...>')
  .description('Run a TQL query (quote the whole query)')
  .option('--config-dir <dir>', 'Config directory', '.')
  .action(async (eql: string[], opts) => {
    const { TrellisDb } = await import('../client/sdk.js');
    const db = await TrellisDb.fromConfig(opts.configDir);
    const result = await db.query(eql.join(' '));
    console.log(JSON.stringify(result.bindings, null, 2));
    console.log(chalk.dim(`Execution time: ${result.executionTime}ms`));
    db.close();
  });

// trellis db upload
db.command('upload <file>')
  .description('Upload a file to the blob store')
  .option('--config-dir <dir>', 'Config directory', '.')
  .option('--type <mime>', 'MIME type (auto-detected if omitted)')
  .action(async (filePath, opts) => {
    const { readFileSync } = await import('fs');
    const { extname } = await import('path');
    const { TrellisDb } = await import('../client/sdk.js');

    const mimeMap: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.pdf': 'application/pdf',
      '.json': 'application/json',
      '.txt': 'text/plain',
    };
    const contentType =
      opts.type ??
      mimeMap[extname(filePath).toLowerCase()] ??
      'application/octet-stream';

    const buffer = readFileSync(filePath);
    const db = await TrellisDb.fromConfig(opts.configDir);
    const result = await db.upload(new Uint8Array(buffer), contentType);
    console.log(chalk.green(`✓ Uploaded`));
    console.log(chalk.dim(`  Hash: ${result.hash}`));
    console.log(chalk.dim(`  Size: ${result.size} bytes`));
    db.close();
  });

// trellis db import
db.command('import <file>')
  .description('Import data from CSV, JSON, NDJSON, or Parquet')
  .requiredOption('--type <type>', 'Entity type to assign to each record')
  .option('--id-field <field>', 'Field to use as entity ID')
  .option('--limit <n>', 'Max rows to import')
  .option('--config-dir <dir>', 'Config directory', '.')
  .option('--tenant <id>', 'Tenant ID')
  .action(async (filePath, opts) => {
    const { readConfig } = await import('../client/config.js');
    const { TenantPool } = await import('../server/tenancy.js');
    const { importFile } = await import('../server/import.js');

    const config = readConfig(opts.configDir);
    if (!config?.dbPath) {
      console.error(
        chalk.red('No .trellis-db.json found. Run `trellis db init` first.'),
      );
      process.exit(1);
    }

    const pool = new TenantPool(config.dbPath);
    const kernel = await pool.preload(opts.tenant ?? null);

    const result = await importFile(kernel, filePath, {
      type: opts.type,
      idField: opts.idField,
      limit: opts.limit ? parseInt(opts.limit) : undefined,
    });

    console.log(chalk.green(`✓ Import complete`));
    console.log(chalk.dim(`  Imported: ${result.imported}`));
    console.log(chalk.dim(`  Skipped:  ${result.skipped}`));
    if (result.errors.length > 0) {
      console.log(chalk.yellow(`  Errors:   ${result.errors.length}`));
      result.errors.slice(0, 5).forEach((e) => {
        console.log(chalk.red(`    Row ${e.row}: ${e.message}`));
      });
    }
    pool.closeAll();
  });

function registerDeployOptions(cmd: import('commander').Command) {
  return cmd
    .requiredOption('--name <name>', 'Room slug (becomes <name>.sprites.app)')
    .option(
      '--key <key>',
      'API key for the deployed server (auto-generated if omitted)',
    )
    .option('--jwt-secret <secret>', 'JWT secret (auto-generated if omitted)')
    .option(
      '--port <port>',
      'Port inside Sprite (live default: 8080 — Sprites public URL)',
    )
    .option('--config-dir <dir>', 'Directory for .trellis-db.json', '.')
    .option(
      '--stub',
      'Validate name and write config only — skip Sprites provisioning',
      false,
    );
}

async function handleDeployCommand(opts: {
  name: string;
  key?: string;
  jwtSecret?: string;
  port?: string;
  configDir?: string;
  stub?: boolean;
}) {
  const { runDeployCli } = await import('./deploy-cli.js');
  await runDeployCli(opts);
}

// trellis db deploy
registerDeployOptions(
  db
    .command('deploy')
    .description('Deploy Trellis DB to a Sprites cloud environment'),
).action(handleDeployCommand);

// trellis deploy — top-level alias (TurtleDB Cloud C0)
registerDeployOptions(
  program
    .command('deploy')
    .description('Deploy a managed TurtleDB room node to Sprites'),
).action(handleDeployCommand);

// ---------------------------------------------------------------------------
// trellis vm — Sprite VM management
// ---------------------------------------------------------------------------

const vmProgram = new Command('vm');
vmProgram
  .description('Manage Sprites VMs')
  .option('-s, --sprite <name>', 'Sprite name to operate on');

async function getSpriteName(spriteOption?: string): Promise<string> {
  if (spriteOption) return spriteOption;
  const { getActiveSprite } = await import('../server/vm-config.js');
  const active = getActiveSprite();
  if (active) return active;
  throw new Error(
    'No sprite specified. Use --sprite <name> or set an active sprite with `trellis vm use <name>`',
  );
}

// vm create <name>
vmProgram
  .command('create <name>')
  .description('Create a new Sprite and deploy Trellis DB')
  .option('-k, --api-key <key>', 'API key (auto-generated if omitted)')
  .option('-p, --port <port>', 'Port (default: 3000)', '3000')
  .action(async (name: string, cmdOpts: any) => {
    const { runSpriteCmd, assertSpriteCli } =
      await import('../server/sprites.js');
    const { trackSprite } = await import('../server/vm-config.js');
    const { deploy } = await import('../server/deploy.js');

    try {
      await assertSpriteCli();
      console.log(`Creating Sprite: ${name}...`);
      await runSpriteCmd(['exec', '--sprite', name, 'echo', 'Sprite created']);

      console.log(`Deploying Trellis DB to ${name}...`);
      const result = await deploy({
        name,
        apiKey: cmdOpts.apiKey,
        port: parseInt(cmdOpts.port),
        onProgress: (msg) => console.log(chalk.dim(`  ${msg}`)),
      });

      trackSprite(name, {
        url: result.url,
        hasTrellis: true,
        apiKey: result.apiKey,
      });

      // Slice D — the sprite is a paired device: mint a cloud-sprite device
      // key under the person identity, register it locally, install it on the
      // sprite. Best-effort: without an identity this is skipped with a
      // warning, not fatal.
      try {
        const { provisionSpriteDeviceKey } =
          await import('../identity/sprite-device.js');
        const { installSpriteDeviceKey } = await import('../server/deploy.js');
        const { local, record } = provisionSpriteDeviceKey(
          join(process.cwd(), '.trellis'),
          { name },
        );
        await installSpriteDeviceKey(name, local, (msg) =>
          console.log(chalk.dim(`  ${msg}`)),
        );
        console.log(
          chalk.green(`✓ Sprite paired as device: ${chalk.bold(record.deviceId)}`),
        );
        console.log(chalk.dim(`  Kind: cloud-sprite · transport: ws`));
      } catch (err: any) {
        console.log(
          chalk.yellow(
            `  ⚠ Sprite not paired as a device (${err.message}). Run \`trellis identity init\` to onboard, then re-pair.`,
          ),
        );
      }

      console.log('');
      console.log(
        chalk.green(`✓ Sprite ${name} created and Trellis DB deployed`),
      );
      console.log(chalk.dim(`  URL:    ${result.url}`));
      console.log(chalk.dim(`  Key:    ${result.apiKey}`));
      console.log('');
    } catch (err: any) {
      console.error(chalk.red(`Failed: ${err.message}`));
      process.exit(1);
    }
  });

// vm list
vmProgram
  .command('list')
  .description('List all tracked Sprites')
  .action(async () => {
    const { loadVmConfig } = await import('../server/vm-config.js');

    const config = loadVmConfig();
    const sprites = config.sprites;

    if (Object.keys(sprites).length === 0) {
      console.log(
        'No Sprites tracked. Use `trellis vm create <name>` to create one.',
      );
      return;
    }

    console.log('Tracked Sprites:');
    for (const [name, sprite] of Object.entries(sprites)) {
      const activeMarker =
        config.activeSprite === name ? chalk.green('*') : ' ';
      const trellisStatus = sprite.hasTrellis
        ? chalk.green('✓ Trellis')
        : chalk.dim('○ No Trellis');
      console.log(`${activeMarker} ${name} ${trellisStatus}`);
      console.log(`    URL: ${sprite.url}`);
      if (sprite.lastCheckpoint) {
        console.log(`    Last Checkpoint: ${sprite.lastCheckpoint}`);
      }
      console.log();
    }
  });

// vm use <name>
vmProgram
  .command('use <name>')
  .description('Set the active Sprite')
  .action(async (name: string) => {
    const { runSpriteCmd, assertSpriteCli } =
      await import('../server/sprites.js');
    const { setActiveSprite } = await import('../server/vm-config.js');

    try {
      await assertSpriteCli();
      try {
        await runSpriteCmd(['list']);
      } catch {
        throw new Error(`Sprite ${name} does not exist`);
      }
      setActiveSprite(name);
      console.log(chalk.green(`✓ Active Sprite set to: ${name}`));
    } catch (err: any) {
      console.error(chalk.red(`Failed: ${err.message}`));
      process.exit(1);
    }
  });

// vm destroy <name>
vmProgram
  .command('destroy <name>')
  .description('Destroy a Sprite')
  .action(async (name: string) => {
    const { runSpriteCmd, assertSpriteCli } =
      await import('../server/sprites.js');
    const { untrackSprite } = await import('../server/vm-config.js');

    try {
      await assertSpriteCli();

      const { createInterface } = await import('readline');
      const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      const answer = await new Promise<string>((resolve) => {
        rl.question(
          `Destroy Sprite "${name}"? Cannot be undone. (y/N) `,
          (a) => {
            rl.close();
            resolve(a.trim().toLowerCase());
          },
        );
      });

      if (answer !== 'y' && answer !== 'yes') {
        console.log('Cancelled.');
        return;
      }

      await runSpriteCmd(['destroy', '-s', name, '-y']);
      untrackSprite(name);
      console.log(chalk.green(`✓ Sprite ${name} destroyed`));
    } catch (err: any) {
      console.error(chalk.red(`Failed: ${err.message}`));
      process.exit(1);
    }
  });

// vm exec <cmd...>
vmProgram
  .command('exec <command...>')
  .description('Execute a command on the active Sprite')
  .action(async (command: string[]) => {
    const { runSpriteInteractive, assertSpriteCli } =
      await import('../server/sprites.js');

    try {
      const spriteName = await getSpriteName(vmProgram.opts().sprite);
      console.log(`Executing on ${spriteName}: ${command.join(' ')}`);
      await runSpriteInteractive(['exec', '--sprite', spriteName, ...command]);
    } catch (err: any) {
      console.error(chalk.red(`Failed: ${err.message}`));
      process.exit(1);
    }
  });

// vm console
vmProgram
  .command('console')
  .description('Open an interactive console on the active Sprite')
  .action(async () => {
    const { runSpriteInteractive, assertSpriteCli } =
      await import('../server/sprites.js');

    try {
      const spriteName = await getSpriteName(vmProgram.opts().sprite);
      console.log(`Opening console on ${spriteName}...`);
      await runSpriteInteractive(['console', '--sprite', spriteName]);
    } catch (err: any) {
      console.error(chalk.red(`Failed: ${err.message}`));
      process.exit(1);
    }
  });

// vm sessions
vmProgram
  .command('sessions')
  .description('Manage Sprite sessions')
  .argument('<action>', 'Action: list, attach, or kill')
  .argument('[sessionId]', 'Session ID (required for attach/kill)')
  .action(async (action: string, sessionId?: string) => {
    const { runSpriteCmd, runSpriteInteractive, assertSpriteCli } =
      await import('../server/sprites.js');

    try {
      const spriteName = await getSpriteName(vmProgram.opts().sprite);

      switch (action) {
        case 'list':
          await runSpriteCmd(['sessions', 'list', '--sprite', spriteName]);
          break;
        case 'attach':
          if (!sessionId) throw new Error('Session ID required for attach');
          await runSpriteInteractive([
            'sessions',
            'attach',
            '--sprite',
            spriteName,
            sessionId,
          ]);
          break;
        case 'kill':
          if (!sessionId) throw new Error('Session ID required for kill');
          await runSpriteCmd([
            'sessions',
            'kill',
            '--sprite',
            spriteName,
            sessionId,
          ]);
          console.log(chalk.green(`✓ Killed session ${sessionId}`));
          break;
        default:
          throw new Error(`Invalid action: ${action}`);
      }
    } catch (err: any) {
      console.error(chalk.red(`Failed: ${err.message}`));
      process.exit(1);
    }
  });

// vm url
vmProgram
  .command('url')
  .description('Get or update the URL for the active Sprite')
  .option('--public', 'Get public URL (default)')
  .option('--private', 'Get private URL')
  .option('--update-auth', 'Update authentication')
  .action(async (cmdOpts: any) => {
    const { runSpriteCmd, assertSpriteCli } =
      await import('../server/sprites.js');

    try {
      const spriteName = await getSpriteName(vmProgram.opts().sprite);

      if (cmdOpts.updateAuth) {
        await runSpriteCmd(['url', 'update', '--auth', '--sprite', spriteName]);
        console.log(chalk.green(`✓ Updated authentication for ${spriteName}`));
      } else {
        const urlType = cmdOpts.private ? 'private' : 'public';
        const url = await runSpriteCmd([
          'url',
          urlType,
          '--sprite',
          spriteName,
        ]);
        console.log(url.trim());
      }
    } catch (err: any) {
      console.error(chalk.red(`Failed: ${err.message}`));
      process.exit(1);
    }
  });

// vm proxy
vmProgram
  .command('proxy <ports...>')
  .description('Proxy local ports to the active Sprite')
  .action(async (ports: string[]) => {
    const { runSpriteInteractive, assertSpriteCli } =
      await import('../server/sprites.js');

    try {
      const spriteName = await getSpriteName(vmProgram.opts().sprite);
      console.log(`Proxying ports ${ports.join(', ')} to ${spriteName}...`);
      await runSpriteInteractive(['proxy', '--sprite', spriteName, ...ports]);
    } catch (err: any) {
      console.error(chalk.red(`Failed: ${err.message}`));
      process.exit(1);
    }
  });

// vm checkpoint
vmProgram
  .command('checkpoint')
  .description('Manage Sprite checkpoints')
  .argument('<action>', 'Action: create, list, or restore')
  .option('-m, --milestone <msg>', 'Message for linked milestone (create only)')
  .option('-c, --checkpoint <id>', 'Checkpoint ID (restore only)')
  .action(async (action: string, cmdOpts: any) => {
    const { runSpriteCmd, assertSpriteCli } =
      await import('../server/sprites.js');
    const { loadVmConfig, trackSprite } =
      await import('../server/vm-config.js');

    try {
      const spriteName = await getSpriteName(vmProgram.opts().sprite);

      switch (action) {
        case 'create':
          console.log(`Creating checkpoint for ${spriteName}...`);
          const output = await runSpriteCmd([
            'checkpoint',
            'create',
            '--sprite',
            spriteName,
          ]);
          const match = output.match(/checkpoint-(\S+)\s+created/);
          const checkpointId = match ? match[1] : null;

          let milestoneId: string | undefined;
          if (cmdOpts.milestone) {
            milestoneId = `milestone-${Date.now()}`;
            console.log(`Would create milestone: ${cmdOpts.milestone}`);
          }

          const config = loadVmConfig();
          const spriteConfig = config.sprites[spriteName];
          trackSprite(spriteName, {
            ...spriteConfig,
            lastCheckpoint: checkpointId ?? undefined,
            linkedMilestone: milestoneId,
          });

          console.log(
            chalk.green(`✓ Checkpoint: ${checkpointId || 'unknown'}`),
          );
          break;

        case 'list':
          await runSpriteCmd(['checkpoint', 'list', '--sprite', spriteName]);
          break;

        case 'restore':
          if (!cmdOpts.checkpoint)
            throw new Error('Checkpoint ID required: --checkpoint <id>');
          await runSpriteCmd([
            'checkpoint',
            'restore',
            '--sprite',
            spriteName,
            cmdOpts.checkpoint,
          ]);
          console.log(chalk.green(`✓ Restored: ${cmdOpts.checkpoint}`));
          break;

        default:
          throw new Error(`Invalid action: ${action}`);
      }
    } catch (err: any) {
      console.error(chalk.red(`Failed: ${err.message}`));
      process.exit(1);
    }
  });

// vm cp
vmProgram
  .command('cp <src> <dest>')
  .description('Copy files (use :prefix for remote paths)')
  .action(async (src: string, dest: string) => {
    const { runSpriteCmd, runSpriteCopy, assertSpriteCli } =
      await import('../server/sprites.js');

    try {
      const spriteName = await getSpriteName(vmProgram.opts().sprite);

      const isToSprite = !src.startsWith(':') && dest.startsWith(':');
      const isFromSprite = src.startsWith(':') && !dest.startsWith(':');

      if (isToSprite) {
        await runSpriteCopy(src, spriteName, dest.slice(1));
        console.log(
          chalk.green(`✓ Copied ${src} to ${spriteName}:${dest.slice(1)}`),
        );
      } else if (isFromSprite) {
        await runSpriteCopy(src.slice(1), spriteName, dest);
        console.log(
          chalk.green(`✓ Copied ${spriteName}:${src.slice(1)} to ${dest}`),
        );
      } else {
        await runSpriteCmd(['cp', src, dest]);
        console.log(chalk.green(`✓ Copied ${src} to ${dest}`));
      }
    } catch (err: any) {
      console.error(chalk.red(`Failed: ${err.message}`));
      process.exit(1);
    }
  });

// vm status
vmProgram
  .command('status')
  .description('Show detailed status of the active Sprite')
  .action(async () => {
    const { runSpriteCmd, assertSpriteCli } =
      await import('../server/sprites.js');
    const { loadVmConfig } = await import('../server/vm-config.js');

    try {
      const spriteName = await getSpriteName(vmProgram.opts().sprite);
      const config = loadVmConfig();
      const spriteConfig = config.sprites[spriteName];

      if (!spriteConfig) {
        console.log(chalk.red(`Sprite ${spriteName} not in config`));
        return;
      }

      console.log(`Status for: ${chalk.cyan(spriteName)}`);
      console.log(
        `  Active: ${config.activeSprite === spriteName ? chalk.green('yes') : chalk.dim('no')}`,
      );
      console.log(`  URL: ${spriteConfig.url}`);
      console.log(
        `  Trellis: ${spriteConfig.hasTrellis ? chalk.green('yes') : chalk.dim('no')}`,
      );
      if (spriteConfig.hasTrellis) {
        console.log(
          `  API Key: ${spriteConfig.apiKey ?? chalk.dim('not available')}`,
        );
      }
      if (spriteConfig.lastCheckpoint) {
        console.log(`  Checkpoint: ${spriteConfig.lastCheckpoint}`);
      }
    } catch (err: any) {
      console.error(chalk.red(`Failed: ${err.message}`));
      process.exit(1);
    }
  });

// vm code
vmProgram
  .command('code [name]')
  .description('Create Sprite, deploy Trellis, open in browser')
  .action(async (nameOpt?: string) => {
    const { runSpriteCmd, assertSpriteCli } =
      await import('../server/sprites.js');
    const { loadVmConfig, trackSprite, getActiveSprite } =
      await import('../server/vm-config.js');
    const { deploy } = await import('../server/deploy.js');
    const openUrl = (url: string) => {
      const cmd =
        process.platform === 'darwin'
          ? 'open'
          : process.platform === 'linux'
            ? 'xdg-open'
            : null;
      if (!cmd) {
        console.log(url);
        return;
      }
      const { spawn } = require('child_process');
      spawn(cmd, [url], { stdio: 'ignore', detached: true }).unref();
    };

    try {
      await assertSpriteCli();

      const spriteName = nameOpt || getActiveSprite();
      if (!spriteName) {
        throw new Error(
          'No sprite name and no active sprite. Use `trellis vm use <name>` first.',
        );
      }

      try {
        await runSpriteCmd(['list']);
      } catch {
        console.log(`Creating ${spriteName}...`);
        await runSpriteCmd(['exec', '--sprite', spriteName, 'echo', 'created']);
      }

      const config = loadVmConfig();
      const spriteConfig = config.sprites[spriteName];

      if (!spriteConfig?.hasTrellis) {
        console.log(`Deploying Trellis to ${spriteName}...`);
        const result = await deploy({
          name: spriteName,
          onProgress: (msg) => console.log(chalk.dim(`  ${msg}`)),
        });
        trackSprite(spriteName, {
          url: result.url,
          hasTrellis: true,
          apiKey: result.apiKey,
        });
        console.log(chalk.green(`✓ Deployed`));
      }

      const url = spriteConfig?.url || `https://${spriteName}.sprites.app`;
      console.log(`Opening ${url}...`);
      openUrl(url);
    } catch (err: any) {
      console.error(chalk.red(`Failed: ${err.message}`));
      process.exit(1);
    }
  });

program.addCommand(vmProgram);

// ---------------------------------------------------------------------------
// trellis season — opt-in domain onboarding
// ---------------------------------------------------------------------------

program
  .command('season')
  .description('Enrich project context for agents — interactive Q&A')
  .option('-p, --path <path>', 'Repository path', '.')
  .option('--reset', 'Re-run even if previously configured')
  .action(async (opts) => {
    const rootPath = resolveRepoRoot(opts.path);

    const { createInterface } = await import('readline');
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    const ask = (q: string): Promise<string> =>
      new Promise((r) => rl.question(q, (a) => r(a.trim())));

    // Load existing context
    const context = await inferProjectContext(rootPath);

    console.log(
      chalk.bold("\n  Trellis Season — let's enrich your project context\n"),
    );
    console.log(chalk.dim(`  Current domain: ${context.domain ?? '(none)'}`));
    console.log(
      chalk.dim(`  Current ecosystem: ${context.ecosystem ?? '(none)'}\n`),
    );

    const domain = await ask(
      `  What domain does this project serve? [${context.domain ?? ''}]: `,
    );
    const description = await ask(
      `  One-sentence description: [${context.description ?? ''}]: `,
    );
    const toolsRaw = await ask('  Key tools or frameworks (comma-separated): ');
    const ontologiesRaw = await ask(
      '  Domain ontologies to register (comma-separated, or skip): ',
    );

    rl.close();

    // Build updated context
    const updatedContext = {
      ...context,
      domain: domain || context.domain,
      description: description || context.description,
    };

    // Write updated scaffold
    const profile = loadProfile();
    writeAgentScaffold(rootPath, { profile, context: updatedContext });

    // Also update agent-context.json with tools/ontologies
    const agentContextPath = join(
      rootPath,
      '.trellis',
      'agents',
      'agent-context.json',
    );
    try {
      const { readFileSync, writeFileSync } = await import('fs');
      const existing = JSON.parse(readFileSync(agentContextPath, 'utf-8'));
      existing.domain = updatedContext.domain;
      if (toolsRaw) {
        existing.tools = toolsRaw
          .split(',')
          .map((s: string) => s.trim())
          .filter(Boolean);
      }
      if (ontologiesRaw) {
        existing.ontologies = ontologiesRaw
          .split(',')
          .map((s: string) => s.trim())
          .filter(Boolean);
      }
      existing.generatedAt = new Date().toISOString();
      existing.confidence = 'high';
      writeFileSync(agentContextPath, JSON.stringify(existing, null, 2));
    } catch { }

    console.log();
    console.log(chalk.green('✓ Project context updated'));
    console.log(
      `  ${chalk.dim('AGENTS.md:')}         .trellis/agents/AGENTS.md`,
    );
    console.log(
      `  ${chalk.dim('Agent config:')}      .trellis/agents/agent-context.json`,
    );
    if (updatedContext.domain) {
      console.log(
        `  ${chalk.dim('Domain:')}            ${chalk.cyan(updatedContext.domain)}`,
      );
    }
    console.log();
  });

// ---------------------------------------------------------------------------
// trellis code / trellis ide — Launch OpenCode in Harness mode
// ---------------------------------------------------------------------------

program
  .command('code')
  .alias('ide')
  .description(
    'Launch OpenCode in "Harness" mode, bridged to this Trellis repository',
  )
  .option('-p, --path <path>', 'Repository path', '.')
  .option('-m, --model <model>', 'OpenCode model to use')
  .option('-w, --web', 'Launch MCP server in HTTP mode for web client access')
  .option('--mcp-port <port>', 'MCP HTTP server port (default: 3333)', '3333')
  .option('--no-init', 'Skip initialization even if not a Trellis workspace')
  .action(async (opts) => {
    const { resolve, dirname, join } = await import('path');
    const { existsSync } = await import('fs');
    const { spawn } = await import('child_process');
    const { readFileSync } = await import('fs');
    const { createServer: createHttpServer } = await import('http');
    const rootPath = findRepoRoot(opts.path) ?? resolve(opts.path);

    // ── Step 1: Initialize Trellis workspace ──────────────────────────
    if (!opts.noInit) {
      if (!TrellisVcsEngine.isRepo(rootPath)) {
        console.log(chalk.dim('Not a Trellis workspace — initializing…'));
        await runInit(rootPath, {
          interactive: false,
        });
        console.log(chalk.green('✓ Initialized Trellis repository'));
      }
    }

    // ── Step 2: Locate binaries ───────────────────────────────────────
    function findOpencode(): string | null {
      const here = dirname(process.argv[1]);
      const candidates = [
        join(here, '..', 'node_modules', '.bin', 'opencode'),
        join(here, '..', '..', 'node_modules', '.bin', 'opencode'),
      ];
      let dir = here;
      for (let i = 0; i < 5; i++) {
        const p = join(dir, 'node_modules', '.bin', 'opencode');
        if (existsSync(p)) return p;
        dir = dirname(dir);
      }
      for (const p of candidates) {
        if (existsSync(p)) return p;
      }
      return null;
    }

    function findMcpServer(): string | null {
      const here = dirname(process.argv[1]);
      const candidates = [
        join(here, '..', '..', 'src', 'mcp', 'index.ts'),
        join(here, '..', 'src', 'mcp', 'index.ts'),
        join(here, '..', '..', '..', 'src', 'mcp', 'index.ts'),
        join(here, '..', 'mcp', 'index.js'),
        join(here, '..', 'mcp', 'index.ts'),
        join(here, 'mcp', 'index.ts'),
      ];
      for (const p of candidates) {
        if (existsSync(p)) return p;
      }
      return null;
    }

    const opencode = findOpencode();
    if (!opencode) {
      console.error(
        chalk.red(
          'OpenCode not found. Try running `bun install` or `npm install -g opencode-ai`.',
        ),
      );
      process.exit(1);
    }

    const mcp = findMcpServer();
    if (!mcp) {
      console.error(chalk.red('Trellis MCP server not found.'));
      process.exit(1);
    }

    // ── Step 3: Start MCP server and wait for readiness ──────────────
    const mcpPort = parseInt(opts.mcpPort, 10) || 3333;
    const mcpUrl = `http://localhost:${mcpPort}`;

    console.log(chalk.green(`⚡ Spinning up Trellis Agentic Harness...`));
    console.log(chalk.dim(`   Root:    ${rootPath}`));
    console.log(chalk.dim(`   MCP:     ${mcp}`));
    console.log(chalk.dim(`   Agent:   OpenCode`));
    if (opts.web) {
      console.log(chalk.dim(`   Web:     ${mcpUrl}`));
    }
    console.log('');

    let mcpProcess: ReturnType<typeof spawn> | null = null;

    if (opts.web) {
      console.log(chalk.dim(`   Starting MCP server on port ${mcpPort}…`));
      mcpProcess = spawn(
        'bun',
        [
          'run',
          mcp,
          '--quiet',
          '--path',
          rootPath,
          '--http',
          '--port',
          String(mcpPort),
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: false,
        },
      );

      mcpProcess.stderr?.on('data', (data) => {
        const msg = data.toString();
        if (!msg.includes('TrellisVCS MCP Server')) {
          process.stderr.write(chalk.dim(`   [mcp] ${msg}`));
        }
      });

      mcpProcess.on('error', (err) => {
        console.error(
          chalk.red(`\n✗ MCP server failed to start: ${err.message}`),
        );
        process.exit(1);
      });

      // Wait for MCP server to be ready
      const ready = await waitForMcpReady(mcpUrl, 10_000);
      if (!ready) {
        console.error(chalk.red(`\n✗ MCP server did not become ready in time`));
        if (mcpProcess) {
          mcpProcess.kill();
        }
        process.exit(1);
      }
      console.log(chalk.green(`✓ MCP server ready at ${mcpUrl}`));
    }

    // ── Step 4: Launch OpenCode with MCP config ──────────────────────
    const args = [rootPath];
    if (opts.model) {
      args.push('--model', opts.model);
    }

    const mcpServers = {
      mcpServers: {
        'trellis-vcs': opts.web
          ? {
            url: `${mcpUrl}/sse`,
          }
          : {
            command: 'bun',
            args: ['run', mcp, '--quiet', '--path', rootPath],
          },
      },
    };

    const child = spawn(opencode, args, {
      stdio: 'inherit',
      env: {
        ...process.env,
        OPENCODE_MCP_CONFIG: JSON.stringify(mcpServers),
        OPENCODE_THEME: 'everforest',
        OPENCODE_ACCENT_COLOR: '#a7c080',
        OPENCODE_HEADER_TEXT: '🌿 trellis harness',
        OPENCODE_BRAND_LOGO: 'trellis',
      },
    });

    child.on('exit', (code) => {
      if (mcpProcess) {
        mcpProcess.kill();
      }
      if (code === 0) {
        console.log(chalk.green('\n✓ Agentic session complete.'));
      } else {
        console.log(chalk.yellow(`\n⚠ Agent session exited with code ${code}`));
      }
      process.exit(code ?? 0);
    });
  });

// ---------------------------------------------------------------------------
// trellis studio — Launch Trellis Studio (delegates to turtlecode CLI)
// ---------------------------------------------------------------------------

program
  .command('studio')
  .alias('web')
  .description('Launch Trellis Studio in your browser, bridged to this repo')
  .option('-p, --path <path>', 'Repository path', '.')
  .option('--port <port>', 'Studio HTTP port (defaults to turtlecode default)')
  .option(
    '--new',
    'Open the new-project prompt instead of the current directory',
  )
  .option('--no-open', 'Do not auto-open the browser')
  .option('--no-init', 'Skip initialization even if not a Trellis workspace')
  .option('--quiet-backend', 'Suppress backend stdout/stderr')
  .allowUnknownOption(true)
  .action(async (opts, command) => {
    const { resolve } = await import('path');
    const { existsSync, readFileSync } = await import('fs');
    const { spawn } = await import('child_process');
    const { createRequire } = await import('module');
    const path = await import('path');
    const rootPath = findRepoRoot(opts.path) ?? resolve(opts.path);

    if (!opts.noInit) {
      if (!TrellisVcsEngine.isRepo(rootPath)) {
        console.log(chalk.dim('Not a Trellis workspace — initializing…'));
        await runInit(rootPath, { interactive: false });
        console.log(chalk.green('✓ Initialized Trellis repository'));
      }
    }

    const requireFn = createRequire(import.meta.url);
    let turtlecodeBin: string | null = null;
    try {
      const pkgPath = requireFn.resolve('turtlecode/package.json');
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
      const binRel =
        typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.turtlecode;
      if (binRel) {
        const candidate = path.join(path.dirname(pkgPath), binRel);
        if (existsSync(candidate)) turtlecodeBin = candidate;
      }
    } catch {
      // turtlecode not installed alongside trellis
    }

    const passthrough: string[] = [];
    if (opts.port) passthrough.push('--port', String(opts.port));
    if (opts.new) passthrough.push('--new');
    if (!opts.open) passthrough.push('--no-open');
    if (opts.quietBackend) passthrough.push('--quiet-backend');
    // Forward any extra unrecognized args (e.g. --backend <url>)
    const extra = command.args ?? [];
    passthrough.push(...extra);

    // Pin the package explicitly: a bare `npx turtlecode` run from a project
    // whose package.json is named `turtlecode` resolves to that local package
    // (no bin) and fails with "could not determine executable to run".
    const spawnArgs = turtlecodeBin
      ? [turtlecodeBin, ...passthrough]
      : ['--yes', '--package=turtlecode@latest', 'turtlecode', ...passthrough];
    const spawnCmd = turtlecodeBin ? process.execPath : 'npx';

    console.log(chalk.green('⚡ Launching Trellis Studio...'));
    console.log(chalk.dim(`   Project: ${rootPath}`));
    console.log('');

    const child = spawn(spawnCmd, spawnArgs, {
      stdio: 'inherit',
      cwd: rootPath,
      env: process.env,
      // turtlecode is an optional peer since 4.0.3, so the npx fallback is a
      // normal path. On Windows `npx` is `npx.cmd`, which Node only spawns
      // through a shell (otherwise ENOENT/EINVAL).
      shell: !turtlecodeBin && process.platform === 'win32',
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' && !turtlecodeBin) {
        console.error(
          chalk.red(
            '\nCould not find `turtlecode`. Reinstall trellis, or install turtlecode globally: `npm i -g turtlecode`\n',
          ),
        );
      } else {
        console.error(chalk.red(`\nFailed to launch Studio: ${err.message}`));
      }
      process.exit(1);
    });

    const shutdown = () => {
      if (!child.killed) child.kill();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    child.on('exit', (code) => {
      process.exit(code ?? 0);
    });
  });

async function waitForMcpReady(
  url: string,
  timeoutMs: number,
): Promise<boolean> {
  const { get } = await import('http');
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await new Promise<void>((resolve) => setTimeout(resolve, 500));
    try {
      const res = await new Promise<any>((resolve, reject) => {
        const req = get(`${url}/health`, resolve);
        req.on('error', reject);
        req.setTimeout(2000);
      });
      if (res.statusCode === 200) {
        return true;
      }
    } catch {
      // Server not ready yet, retry
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// trellis cms — Manage CMS entities and component-library registrations
// ---------------------------------------------------------------------------

const cmsCmd = program
  .command('cms')
  .description('Manage CMS entities (collections, libraries, schemas)');

cmsCmd
  .command('register-library <pkg>')
  .description(
    'Register a Svelte 5 component library as DesignComponent entities. ' +
    'The package must ship dist/components.json (see @turtle.tech/ui for the format).',
  )
  .option('-p, --path <path>', 'Repository path', '.')
  .option('--url <url>', 'Trellis server URL', 'http://localhost:4096')
  .option(
    '--dry-run',
    'Print the facts that would be asserted without contacting the server',
  )
  .action(async (pkg: string, opts: any) => {
    const rootPath = resolveRepoRoot(opts.path);

    const { readFileSync, existsSync } = await import('fs');
    const manifestPath = join(
      rootPath,
      'node_modules',
      pkg,
      'dist',
      'components.json',
    );

    if (!existsSync(manifestPath)) {
      console.error(chalk.red(`✗ No manifest at ${manifestPath}`));
      console.error(
        chalk.dim(
          `  Install ${pkg} in this repo and ensure it ships dist/components.json.`,
        ),
      );
      process.exit(1);
    }

    let manifest: {
      package: string;
      version: string;
      components: Array<{
        component: string;
        slug: string;
        source?: string;
        editable?: unknown[];
      }>;
    };
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (err: any) {
      console.error(chalk.red(`✗ Manifest is not valid JSON: ${manifestPath}`));
      console.error(chalk.dim(`  ${err?.message ?? String(err)}`));
      process.exit(1);
    }

    const { package: pkgName, version, components } = manifest;
    if (!Array.isArray(components) || components.length === 0) {
      console.error(chalk.yellow(`⚠ Manifest is empty: ${manifestPath}`));
      process.exit(1);
    }

    const pkgSlug = pkgName.replace(/^@/, '').replace(/\//g, '__');
    const now = new Date().toISOString();
    const facts: Array<{ e: string; a: string; v: unknown }> = [];

    for (const comp of components) {
      const id = `design:component:${pkgSlug}:${comp.slug}`;
      facts.push(
        { e: id, a: 'type', v: 'DesignComponent' },
        { e: id, a: 'label', v: comp.component },
        { e: id, a: 'package', v: pkgName },
        { e: id, a: 'packageVersion', v: version },
        { e: id, a: 'slug', v: comp.slug },
        { e: id, a: 'source', v: comp.source ?? '' },
        { e: id, a: 'editable', v: JSON.stringify(comp.editable ?? []) },
        { e: id, a: 'createdAt', v: now },
      );
    }

    if (opts.dryRun) {
      console.log(chalk.dim('── Dry run: would assert these facts ──'));
      console.log(JSON.stringify(facts, null, 2));
      console.log(
        chalk.dim(
          `── ${facts.length} facts across ${components.length} components ──`,
        ),
      );
      return;
    }

    const url = new URL('/trellis/store/assert', opts.url);
    url.searchParams.set('directory', rootPath);

    const meta = {
      actor: 'cli:trellis',
      actorKind: 'user',
      source: 'trellis-cms-register-library',
      relatedEntities: [...new Set(facts.map((f) => f.e))],
    };

    try {
      const res = await fetch(url.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ facts, meta }),
      });

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        console.error(chalk.red(`✗ Assert failed: HTTP ${res.status}`));
        if (body) console.error(chalk.dim(`  ${body.slice(0, 400)}`));
        process.exit(1);
      }

      const body = (await res.json().catch(() => ({ added: 0 }))) as {
        added?: number;
      };
      console.log(
        chalk.green(
          `✓ Registered ${chalk.bold(String(components.length))} components from ${chalk.bold(pkgName)}@${version}`,
        ),
      );
      console.log(`  ${chalk.dim('Facts added:')} ${body.added ?? '?'}`);
      console.log(`  ${chalk.dim('Workspace:')}   ${rootPath}`);
      for (const comp of components) {
        console.log(
          `  ${chalk.dim('•')} ${comp.component} ${chalk.dim(`(design:component:${pkgSlug}:${comp.slug})`)}`,
        );
      }
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      console.error(
        chalk.red(`✗ Could not reach Trellis server at ${opts.url}`),
      );
      console.error(chalk.dim(`  ${msg}`));
      console.error(
        chalk.dim(
          `  Hint: start the Trellis backend (e.g. open the turtlecode IDE) and retry.`,
        ),
      );
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// Federation Commands
// ---------------------------------------------------------------------------

program
  .command('federation')
  .description('Manage federation workspace subscriptions (legacy)')
  .argument('[action]', '"add", "remove", or "list" (default: list)')
  .argument('[name]', 'Remote name (for add/remove)')
  .argument('[path]', 'Remote path (for add)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (action, name, path, opts) => {
    const rootPath = resolveRepoRoot(opts.path);
    const { RemoteManager } = await import('../federation/remote-manager.js');
    const remoteManager = new RemoteManager(join(rootPath, '.trellis'));

    try {
      if (!action || action === 'list') {
        const remotes = remoteManager.listRemotes();
        if (remotes.length === 0) {
          console.log(chalk.dim('No remotes configured.'));
          return;
        }
        console.log(chalk.bold(`Remotes (${remotes.length})\n`));
        for (const remote of remotes) {
          const lastPulled = remote.pulledAt
            ? chalk.dim(
              ` (pulled ${new Date(remote.pulledAt).toLocaleDateString()})`,
            )
            : chalk.dim(' (never pulled)');
          console.log(
            `  ${chalk.cyan(remote.name)}: ${remote.path}${lastPulled}`,
          );
        }
        return;
      }

      if (action === 'add') {
        if (!name) {
          console.error(chalk.red('Error: Remote name required for add'));
          process.exit(1);
        }
        if (!path) {
          console.error(chalk.red('Error: Remote path required for add'));
          process.exit(1);
        }

        remoteManager.addRemote(name, path);
        console.log(chalk.green(`✓ Added remote '${name}' -> ${path}`));
        return;
      }

      if (action === 'remove') {
        if (!name) {
          console.error(chalk.red('Error: Remote name required for remove'));
          process.exit(1);
        }

        remoteManager.removeRemote(name);
        console.log(chalk.green(`✓ Removed remote '${name}'`));
        return;
      }

      console.error(chalk.red(`Unknown action: ${action}`));
      process.exit(1);
    } catch (error) {
      console.error(chalk.red(`Error: ${error}`));
      process.exit(1);
    }
  });

program
  .command('pull')
  .description('Pull operations from remote workspaces')
  .option('-p, --path <path>', 'Repository path', '.')
  .option('--remote <remote>', 'Pull from specific remote only')
  .action(async (opts) => {
    const rootPath = resolveRepoRoot(opts.path);
    const { RemoteManager } = await import('../federation/remote-manager.js');
    const remoteManager = new RemoteManager(join(rootPath, '.trellis'));

    const engine = new TrellisVcsEngine({
      rootPath,
      provenance: PROVENANCE.cli,
    });
    engine.open();

    try {
      if (opts.remote) {
        // Pull from specific remote
        const result = await remoteManager.pullRemote(opts.remote, engine);
        console.log(chalk.bold(`Pull from ${opts.remote}\n`));
        console.log(`  ${chalk.dim('New ops:')} ${result.newOps}`);
        if (result.errors.length > 0) {
          console.log(`  ${chalk.dim('Errors:')} ${result.errors.join(', ')}`);
        }
        console.log(`  ${chalk.dim('Duration:')} ${result.durationMs}ms`);
      } else {
        // Pull from all remotes
        const result = await remoteManager.pullAll(engine);
        console.log(chalk.bold('Pull from all remotes\n'));
        console.log(`  ${chalk.dim('Total new ops:')} ${result.totalNewOps}`);
        console.log(`  ${chalk.dim('Duration:')} ${result.totalDurationMs}ms`);

        for (const remoteResult of result.results) {
          const status =
            remoteResult.errors.length > 0 ? chalk.red('✗') : chalk.green('✓');
          console.log(
            `  ${status} ${remoteResult.remote}: ${remoteResult.newOps} new ops`,
          );
          if (remoteResult.errors.length > 0) {
            for (const error of remoteResult.errors) {
              console.log(`    ${chalk.dim(error)}`);
            }
          }
        }
      }
    } catch (error) {
      console.error(chalk.red(`Pull failed: ${error}`));
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------

program
  .command('skills')
  .description('Install Trellis agent skills using the skills CLI (npx skills)')
  .argument('[args...]', 'Additional arguments to pass to the skills CLI')
  .allowUnknownOption()
  .action(async () => {
    const skillsIndex = process.argv.indexOf('skills');
    const extraArgs =
      skillsIndex !== -1 ? process.argv.slice(skillsIndex + 1) : [];

    const { spawnSync } = await import('child_process');

    const skillsArgs = ['skills', 'add', 'trentbrew/trellis', ...extraArgs];
    console.log(chalk.cyan('  Installing Trellis agent skills...'));
    console.log(chalk.dim(`  Running: npx ${skillsArgs.join(' ')}\n`));

    if (process.env.TRELLIS_CLI_DRY_RUN === '1') {
      return;
    }

    const result = spawnSync('npx', skillsArgs, {
      stdio: 'inherit',
      shell: true,
    });

    if (result.error) {
      console.error(
        chalk.red(`\n✗ Failed to run skills CLI: ${result.error.message}`),
      );
      process.exit(1);
    }

    if (result.status !== 0) {
      process.exit(result.status ?? 1);
    }
  });

// ---------------------------------------------------------------------------
// trellis mcp — Room MCP bridge for stdio-only clients
// ---------------------------------------------------------------------------

const mcpProgram = program
  .command('mcp')
  .description('MCP servers and remote room bridges');

mcpProgram
  .command('bridge')
  .description(
    'stdio proxy to a remote Trellis room MCP endpoint (Streamable HTTP)',
  )
  .option('-r, --room <url>', 'Room base URL or full /mcp URL')
  .option('-k, --api-key <key>', 'API key (defaults to .trellis-db.json)')
  .option('--tenant <id>', 'Default tenant (e.g. embed-design-review)')
  .option(
    '--playground-room <slug>',
    'Playground ?room= slug → tenant embed-{slug}',
  )
  .option('--config-dir <dir>', 'Directory containing .trellis-db.json', '.')
  .option('--quiet', 'Suppress stderr startup message')
  .action(async (opts) => {
    const { runRoomMcpBridge } = await import('../mcp/bridge.js');
    try {
      await runRoomMcpBridge({
        room: opts.room,
        apiKey: opts.apiKey,
        tenant: opts.tenant,
        playgroundRoom: opts.playgroundRoom,
        configDir: opts.configDir,
        quiet: !!opts.quiet,
      });
    } catch (err) {
      console.error(
        chalk.red(err instanceof Error ? err.message : String(err)),
      );
      process.exit(1);
    }
  });

const gatewayProgram = mcpProgram
  .command('gateway')
  .description('Hosted MCP discovery gateway (mcp.trellis.computer pattern)');

gatewayProgram
  .command('serve')
  .description('Start discovery-only MCP gateway (list_rooms, connect_room)')
  .option('-p, --port <port>', 'HTTP port', '3940')
  .option('--config-dir <dir>', 'Directory for .trellis-db.json lookup', '.')
  .option(
    '--public-url <url>',
    'Public URL for OAuth metadata (default: http://localhost:<port>)',
  )
  .action(async (opts) => {
    const { startGatewayServer } = await import('../mcp/gateway-serve.js');
    const port = parseInt(opts.port, 10) || 3940;
    const publicUrl = opts.publicUrl?.trim() || `http://localhost:${port}`;
    const server = await startGatewayServer({
      port,
      configDir: opts.configDir,
      publicUrl,
    });

    console.log(chalk.green('✓ Trellis MCP discovery gateway running'));
    console.log(chalk.dim(`  Public:   ${publicUrl}`));
    console.log(chalk.dim(`  MCP:      ${publicUrl}/mcp`));
    console.log(chalk.dim(`  Gateway:  ${publicUrl}/gateway/mcp`));
    console.log(chalk.dim(`  Health:   ${publicUrl}/health`));
    console.log(
      chalk.dim(
        `  OAuth:    ${publicUrl}/.well-known/oauth-protected-resource`,
      ),
    );
    console.log('');
    console.log(chalk.bold('Tools: list_rooms, get_room, connect_room'));

    await new Promise<void>((resolve) => {
      const shutdown = () => {
        server.stop();
        resolve();
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    });
  });

gatewayProgram
  .command('deploy')
  .description('Deploy discovery gateway to Sprites (mcp.trellis.computer)')
  .requiredOption('--name <name>', 'Sprite name (e.g. mcp-gateway)')
  .option(
    '--public-url <url>',
    'Vanity URL for agents',
    'https://mcp.trellis.computer',
  )
  .option('--port <port>', 'Port inside Sprite (default: 8080)')
  .option(
    '--config-dir <dir>',
    'Directory for gateway config + room registry',
    '.',
  )
  .option(
    '--rooms-file <path>',
    'Extra rooms JSON merged into .trellis-rooms.json at deploy',
  )
  .option('--stub', 'Write config only — skip Sprites provisioning', false)
  .action(async (opts) => {
    const { runGatewayDeployCli } = await import('./gateway-deploy-cli.js');
    await runGatewayDeployCli({
      name: opts.name,
      publicUrl: opts.publicUrl,
      port: opts.port,
      configDir: opts.configDir,
      roomsFile: opts.roomsFile,
      stub: !!opts.stub,
    });
  });

// ---------------------------------------------------------------------------
// trellis lane (Agent Lanes W2)
// ---------------------------------------------------------------------------

registerLaneCommands(program);
registerGuardCommand(program);
registerAdminCommands(program);
registerTestCommands(program);
registerBrowserCommands(program);
registerProtocolCommands(program);
registerContextCommands(program);
registerDoctorCommand(program);
registerQueryStressCommand(program);
registerStorageCommand(program);
registerRemoteCommands(program);
registerCloneCommands(program);
registerLedgerSpriteCommands(program);
registerSyncCommands(program);
registerPeerSyncCommands(program);
registerRegistryCommands(program);
registerPublishCommands(program);
registerOpsCommands(program);
registerWorkflowCommands(program);
registerPipelineCommands(program);
registerAgentCommands(program);
registerProfileCommands(program);
registerEvalCommands(program);
registerPlanCommands(program);
registerSandboxCommands(program);

/** Read all of stdin as a string (used by `identity import`). */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

// ---------------------------------------------------------------------------
// trellis who / trellis presence — ambient agent awareness (TRL stigmergy)
// ---------------------------------------------------------------------------

/** Build this session's presence record from identity, lane env, and claim. */
function gatherPresence(rootPath: string): PresenceInfo {
  const identity = loadIdentity(join(rootPath, '.trellis'));
  const engine = new TrellisVcsEngine({ rootPath, provenance: PROVENANCE.cli });
  engine.open();

  const sessionId = resolveSessionId();
  const laneId = process.env.TRELLIS_LANE_ID;
  const now = new Date().toISOString();

  let branch: string | undefined;
  let claimedIssueId: string | undefined;
  let claimedIssueTitle: string | undefined;

  if (laneId) {
    const current = engine.listBranches().find((b) => b.isCurrent);
    branch = current?.name;
    const claimed = engine
      .listIssues({})
      .find((i) => i.claimedLaneId === laneId);
    if (claimed) {
      claimedIssueId = claimed.id;
      claimedIssueTitle = claimed.title ?? undefined;
    }
  }

  return {
    sessionId,
    agentId: identity?.entityId ?? 'unknown',
    displayName: identity?.displayName ?? 'Unknown',
    client: process.env.TRELLIS_CLIENT ?? process.env.TRELLIS_TRANSPORT ?? 'unknown',
    harness: process.env.TRELLIS_HARNESS ?? process.env.TRELLIS_TRANSPORT,
    provider: process.env.TRELLIS_PROVIDER,
    model: process.env.TRELLIS_MODEL,
    task: claimedIssueTitle ?? branch,
    dir: process.cwd(),
    laneId,
    branch,
    claimedIssueId,
    claimedIssueTitle,
    status: 'active',
    startedAt: now,
    lastHeartbeat: now,
  };
}

/** Compact countdown: `3h12m`, `45m`, `2d3h` (ADR 0066). */
function formatCountdown(ms: number): string {
  const mins = Math.max(0, Math.ceil(ms / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins ? `${hours}h${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d${remHours}h` : `${days}d`;
}

/** Action-only quota badge; `ok`/`unknown`/absent stay invisible in the scan. */
function quotaBadge(q: QuotaView | undefined): string {
  if (!q || q.state === 'unknown' || q.state === 'ok') return '';
  const resetAt = q.resetAt ? new Date(q.resetAt) : undefined;
  const clock = resetAt ? ` ${resetAt.toISOString().slice(11, 16)}Z` : '';
  const countdown = q.msUntilReset && q.msUntilReset > 0
    ? formatCountdown(q.msUntilReset)
    : undefined;
  // An inferred account cache fans out to every session on that account; say
  // so, so it is not mistaken for a per-session measurement.
  const scope = q.verified ? '' : chalk.dim(' (account)');
  if (q.state === 'exhausted') {
    return chalk.red(
      ` · ⛔ quota out${scope}${countdown ? ` · back in ${countdown}` : ''}${clock}`,
    );
  }
  // near
  const pct = typeof q.percentUsed === 'number' ? ` ${q.percentUsed}%` : '';
  return chalk.yellow(
    ` · ⚠ quota${pct}${scope}${countdown ? ` · resets in ${countdown}` : ''}${clock}`,
  );
}

/** One-line availability rollup, shown only when something needs attention. */
function printQuotaSummary(
  summary: ReturnType<typeof summarizeQuota>,
): void {
  if (summary.out === 0 && summary.near === 0) return;
  const parts: string[] = [];
  if (summary.out) parts.push(chalk.red(`${summary.out} out of usage`));
  if (summary.near) parts.push(chalk.yellow(`${summary.near} near limit`));
  if (summary.nextResetAt) {
    const ms = Date.parse(summary.nextResetAt) - Date.now();
    if (ms > 0) {
      parts.push(chalk.dim(`next reset in ${formatCountdown(ms)} (${summary.nextResetAt})`));
    }
  }
  console.log(chalk.bold(`\n  Quota: ${parts.join(' · ')}`));
}

/** Render a census listing: harness · identity · model · work · age (ADR 0052). */
function printCensus(entries: CensusAgent[]): void {
  if (entries.length === 0) {
    console.log(chalk.dim('No agents active in this scope.'));
    return;
  }
  console.log(chalk.bold(`Agents active (${entries.length})\n`));
  for (const e of entries) {
    const id = e.displayName ?? e.agentId ?? e.id;
    const model = e.model
      ? chalk.dim(` ${e.provider ? `${e.provider}/` : ''}${e.model}`)
      : e.provider
        ? chalk.dim(` ${e.provider}`)
        : '';
    // `~` marks inferred (adapter-derived) identity, not harness-reported.
    const mark = e.verified ? '' : chalk.dim('~');
    const lane = e.laneId ? chalk.dim(` ⤷ ${e.laneId}`) : '';
    const work = censusWorkLabel(e);
    const workLabel = work ? ` → ${work}` : '';
    const at = formatRelativeTime(e.lastActivity);
    const dir = e.dir ? chalk.dim(` · ${e.dir}`) : '';
    const quota = quotaBadge(e.quota);
    console.log(
      `  ${chalk.cyan(e.harness)}${mark} ${chalk.bold(id)}${model} ${chalk.dim(`· ${at}`)}${lane}${workLabel}${dir}${quota}`,
    );
  }
}

program
  .command('who')
  .description('Show agents currently working in this repo (ambient presence)')
  .option(
    '--census',
    'Merge harness-native activity (opencode DB, Claude Code) with the ledger',
  )
  .option('--scope <path>', 'Directory tree to census (defaults to --path)')
  .option('--stale <ms>', 'Staleness window in ms', (v) => parseInt(v, 10))
  .option(
    '--quota [state]',
    'Filter census by quota: out, near, ok, unknown, all (bare = out or near)',
  )
  .option('--json', 'Emit machine-readable JSON (no color)')
  .option('-p, --path <path>', 'Repository path', '.')
  .action(async (opts) => {
    const rootPath = resolveRepoRoot(opts.path);
    // Refresh our own heartbeat first so `who` always includes the caller.
    let selfId: string | undefined;
    if (process.env.TRELLIS_LANE_ID || process.env.TRELLIS_SESSION_ID) {
      const self = gatherPresence(rootPath);
      writeHeartbeat(rootPath, self);
      selfId = self.sessionId;
    }

    if (opts.census) {
      const all = await readCensus(opts.scope ?? opts.path ?? '.', {
        staleMs: opts.stale,
      });
      const entries = filterByQuota(all, opts.quota);
      const quotaSummary = summarizeQuota(all);
      if (opts.json) {
        console.log(JSON.stringify({ agents: entries, quotaSummary }, null, 2));
      } else {
        printCensus(entries);
        printQuotaSummary(quotaSummary);
      }
      return;
    }

    const peers = readPresence(rootPath, {
      staleMs: opts.stale,
      selfSessionId: selfId,
    });

    if (peers.length === 0) {
      if (opts.json) {
        console.log(JSON.stringify({ agents: [] }, null, 2));
      } else {
        console.log(chalk.dim('No other agents active in this repo.'));
      }
      return;
    }

    if (opts.json) {
      console.log(JSON.stringify({ agents: peers }, null, 2));
      return;
    }

    console.log(chalk.bold(`Agents working here (${peers.length})\n`));
    for (const p of peers) {
      const at = formatRelativeTime(p.lastHeartbeat);
      const work = p.claimedIssueId
        ? ` → ${p.claimedIssueId}${p.claimedIssueTitle ? ` ${chalk.dim(p.claimedIssueTitle)}` : ''}`
        : p.branch
          ? ` → ${chalk.dim(p.branch)}`
          : '';
      const lane = p.laneId ? chalk.dim(` ⤷ ${p.laneId}`) : '';
      console.log(
        `  ${chalk.cyan(p.client)} ${chalk.bold(p.displayName)} ${chalk.dim(`(${p.agentId})`)} ${chalk.dim(`· ${at}`)}${lane}${work}`,
      );
    }
  });

program
  .command('agents')
  .description('Census agents working in a directory tree (ADR 0052)')
  .option('--scope <path>', 'Directory tree to census', '.')
  .option('--stale <ms>', 'Staleness window in ms', (v) => parseInt(v, 10))
  .option(
    '--quota [state]',
    'Filter by quota: out, near, ok, unknown, all (bare = out or near)',
  )
  .option('--json', 'Emit machine-readable JSON (no color)')
  .action(async (opts) => {
    const all = await readCensus(opts.scope ?? '.', { staleMs: opts.stale });
    const entries = filterByQuota(all, opts.quota);
    const quotaSummary = summarizeQuota(all);
    if (opts.json) {
      console.log(JSON.stringify({ agents: entries, quotaSummary }, null, 2));
    } else {
      printCensus(entries);
      printQuotaSummary(quotaSummary);
    }
  });

program
  .command('presence')
  .description("Manage this session's ambient presence heartbeat")
  .argument('[action]', '"announce" or "clear" (default: announce)')
  .option(
    '--client <client>',
    'Client/provider tag (opencode|claude|gemini|codex)',
  )
  .option('--status <status>', 'active | idle | away', 'active')
  .option('-p, --path <path>', 'Repository path', '.')
  .action((action, opts) => {
    // The default here is a write, so an unrecognized verb used to announce a
    // heartbeat rather than report the typo.
    requireKnownAction(action, ['announce', 'clear']);

    const rootPath = resolveRepoRoot(opts.path);

    if (action === 'clear') {
      const sessionId = resolveSessionId();
      clearHeartbeat(rootPath, sessionId);
      console.log(chalk.green('✓ Presence cleared'));
      return;
    }

    const info = gatherPresence(rootPath);
    if (opts.client) info.client = opts.client;
    info.status = opts.status as PresenceInfo['status'];
    writeHeartbeat(rootPath, info);
    console.log(
      chalk.green(
        `✓ Presence announced as ${info.displayName} (${info.client})`,
      ),
    );
  });

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

program.parseAsync(process.argv).catch(handleCliError);
