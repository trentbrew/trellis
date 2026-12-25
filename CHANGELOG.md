# Changelog

Notable changes by release date and version. See
[trellis.computer/changelog](https://trellis.computer/changelog) for the public
site copy.

## trellis [4.3.5] — 2026-12-24

- **perf(store)** opening a large repo is no longer quadratic in its file count. The duplicate check on every loaded fact scanned all entities sharing the same value (for example every tracked file); it now looks at the entity's own facts. `trellis status` on a repo with 32,772 tracked files goes from 77s to 6.5s. (`40d0d25`)

## trellis [4.3.4] — 2026-12-21

- **fix(cli)** `trellis studio` launches turtlecode with `--package=turtlecode@latest`. A bare `npx turtlecode` resolved to the caller's own package whenever the project was named `turtlecode`, and failed with "could not determine executable to run". 4.3.3 pinned the name without a version, which still failed in that case.

## trellis [4.3.3] — 2026-12-21

- **fix(cli)** pin turtlecode package in studio npx fallback (`f0e155a`)

## trellis [4.3.1] — 2026-12-21

4.3.0 was tagged but never published: `npm publish` runs the full Node test
suite, and 9 test files failed under it. 4.3.1 is 4.3.0 plus the fixes, which
are all in tests apart from the first:

- **fix(cli)** — agent grant writes declare their provenance at the call site.
- **test** — CLI tests run with `HOME` beside the repo they initialize, which
  the `$HOME` init guard below refuses; `cliVersion` expects the build stamp
  after a build; the TRL-216 kernel tests pick their SQLite backend for the
  runtime instead of requiring Bun.

**The snapshot projection changed twice; a full replay runs once on first open.**
`INTEGRATION_SNAPSHOT_VERSION` is now 4, so a snapshot written by 4.2.x or older is
rebuilt from the journal and re-saved. An older CLI on the same repo does the same
in reverse, each time it opens it, until both sides run 4.3.0.

- **fix(engine)** — the integration snapshot is never saved from a store the journal
  did not build (TRL-524). `initRepo()` on an initialized repo now throws instead of
  appending a second genesis and saving an empty snapshot under the real tail. A
  write is saved only when the store held the journal through the prior tail and
  the append added exactly that op; otherwise the store is rebuilt. That also fixes
  a write made after another process appended, which used to save a snapshot
  missing the peer's ops.
- **fix(decompose)** — `vcs:fileDelete` removes the whole file entity (TRL-525,
  [ADR 0071](docs/adr/0071-local-causality-and-merge-semantics.md) decision 6).
  Deleted files no longer keep `size`, `lastModified` and `language`; on this repo a
  full replay drops 51 untyped file entities. Every replay and live write now goes
  through one `applyDecomposed()`.
- **feat(vcs)** — `trellis issue show` lists concurrent writes: each value that
  overrode a write made on another fork of the journal, with the losing value, its
  author and time. Backed by `src/vcs/causal-fold.ts` (exported from `trellis/vcs`),
  a read-only fold under ADR 0071's semantics: an HLC over each op's signed
  timestamp, ancestry through `previousHash`, last writer wins per value.
- **feat(operator)** — `trellis wip` shows a Blocked section; `trellis adr
  list|show|sync` read ADR status and dependencies and sync them as Decision
  entities ([ADR 0070](docs/adr/0070-amendment-and-decisions-as-graph-entities.md)).
  `adr sync` writes only what changed.
- **fix(exports)** — `trellis/browser-core` ships as a standalone browser bundle.
- **feat(identity)** — device kinds come from lexicons ([ADR 0069](docs/adr/0069-declared-vocabularies.md)).
  `trellis pair provision --kind vm` works once a bundle under `~/.trellis/lexicons`
  (or `TRELLIS_LEXICON_PATH`) declares `"extends": { "Device.kind": ["vm"] }`.
  Undeclared kinds still fail, now in the library as well as the CLI (provision,
  register, join, approve). New `trellis lexicon list` / `trellis lexicon values`.
- **fix(cli)** — `trellis init` and `trellis git journal catch-up` refuse `$HOME`;
  `--force-home` overrides.

### Also in 4.3.1 (2026-12-03)

**Snapshot growth is bounded, and three kernel-visible behaviours changed.** If
you read only one entry, read this one.

- **perf(persist)** — snapshot retention, SQLite page-cache bounds, and cheap EAV
  index buckets (`d840d47`, [ADR 0067](docs/adr/0067-sqlite-backed-materialized-store.md)).
  Live hub: `default.sqlite` **2.26 GB → 477 MB**, startup peak **2.6 GB → 1.72 GB**.

**Behavioral changes — check your callers:**

- **Only the newest 2 snapshots are kept.** `saveSnapshot()` now prunes inside its
  transaction, so `TrellisKernel.checkpoint()` rotates instead of appending.
  `boot()` and `timeTravel()` are unaffected (they use the latest snapshot and raw
  ops respectively). **Bun only** — `BetterSqliteKernelBackend` (Node /
  better-sqlite3) still appends every snapshot.
- **`getStats().totalFacts` now counts live facts**, not backing-array slots. It
  used to over-count by one per deleted fact. Affects the stats panels in
  `src/ui/server.ts`.
- **`getAllFacts()` / `snapshot()` are no longer chronological** after a deleted
  slot is reused by a later add: a newer fact can precede an older one. Indexed
  reads (`getFactsByEntity` / `ByAttribute` / `ByValue`) are unchanged and stay
  chronological. CLI fact dumps print in backing-array order.

Contracts are pinned by `test/core/eav-store-contracts.test.ts` and
`test/core/sqlite-snapshot-retention.test.ts`.

- **fix(mcp)** — the VCS MCP server no longer writes a decision record for a
  successful read-only call (failed ones are still recorded), and collects each
  call's engine when it ends. On a 17k-op repo it rests at 70–155 MB instead of
  ~775 MB. Read calls no longer appear in `trellis decision list` or its
  query-shape counts.
- **fix(server)** — `/health` and the `graph_health` MCP tool count ops in the
  database instead of loading the whole op log, which blocked the server for
  seconds on large graphs. Adds `TrellisKernel.opCount()`.
- **perf(mcp)** — `get_graph_summary` reads only the recent ops it shows. Adds
  `TrellisKernel.recentOps()` and an optional `KernelBackend.readTail()`.
- **fix(cli)** — `trellis db serve` prints the API key only to a terminal, so it
  no longer lands in service logs.

## trellis [4.2.2] — 2026-11-19

- **`db serve --host`** — bind the database server to one interface. Default is
  unchanged (all interfaces). The local hub uses `--host 127.0.0.1` so its
  unauthenticated presence relay, which carries live desktop state, is not
  reachable off-machine. (`b286b9d`)

## trellis [4.2.1] — 2026-11-17

_Draft generated from commits since v4.2.0 — review and tighten before publishing._

- **feat(decisions)** decision trace rollup + stats CLI (TRL-61) (`e3d22b9`)

## trellis [4.2.0] — 2026-11-15

**Collection fields grow up: relation/rollup/formula/schedule/sequence/place, plus Nushell-parity terminal tables.**

- **Relation, rollup, and formula collection fields (ADR 0045 Phase 2)** —
  `CollectionField.valueType`'s 7-type allowlist grows into real relation
  targeting (any collection), rollup aggregation over a sibling relation, and
  a formula field reusing the kernel's existing formula engine —
  `compileCollectionSchema`/`validateCollectionField`/`computeCollectionFieldValues`
  all extended, no new computation engine.
- **Schedule field type (turtleOS ADR-0048 Phase 2)** — a `schedule` field
  declares *when* (`once` ISO-8601 or `recurring` RRULE) as data; a
  Harness-side scheduler (ADR-0047) reads it and fires whatever action a
  record declares. This kernel change is the Lexicon half only.
- **Sequence and place collection fields** — generalizes the built-in Issue
  noun's auto-incrementing `SYS-N` pattern into a declarable `sequence` field
  any collection can use (display format `PREFIX-N`, record value is a plain
  integer), and adds `place` as a real, minimum-viable valueType (a
  label/address string; lat/lng is an explicit open question for later).
- **Reserved record attributes are now enforced** — `validateCollectionField`
  rejects a field key that collides with a reserved record attribute
  (`createdBy`, `createdAt`, `lastEditedBy`, `lastEditedAt`, …), closing a gap
  where such a field could silently shadow the real value in every render.
- **Nushell-parity terminal tables** — `formatTerminalCell`/`terminalTableLines`
  drop trailing columns into a single `…` column when the table is wider than
  the terminal (instead of hard-wrapping), repeat the header above the bottom
  border only when the table actually overflows the terminal's visible rows,
  switch the header color to bold green and drop the "first column is cyan"
  convention (Nushell has neither), support an optional per-column header
  icon, and center-truncate long values instead of end-truncating them.
- **Build/CI hygiene** — standardized on bun at the repo root (dropped the
  stray `pnpm-lock.yaml`/`pnpm-workspace.yaml`), committed `bun.lock` with
  frozen installs in CI (an unpinned dependency drift was OOM-ing the
  declaration build), and invoke `tsc` with an explicit 8GB heap so the
  declaration build no longer OOMs at Node's ~4GB default.

## trellis [4.1.4]; 2026-11-17

**Reflink lane worktrees, `bwrap` lane shell isolation, and CLI verb guards.**

- **Reflink lane worktrees**: `provisionWorktree` uses Btrfs reflink clones (with `cp -r` fallback) instead of `git worktree add`, avoiding shared `.git` worktree drift.
- **`trellis lane shell`**: runs interactive lane sessions inside `bwrap` mount/pid/net isolation (no network by default unless `--net`), auto-committing on exit.
- **CLI verb & action guards**: `trellis branch` dispatches `list`/`ls`/`create`/`switch`/`delete` ahead of bare branch names, and `milestone`, `checkpoint`, `identity`, `garden`, `sync`, and `presence` reject unknown bare actions instead of falling through.

## trellis [4.1.3]; 2026-10-28

**ADR 0048 kernel: global Relations and shared overlay binding.**

- **`trellis:Relation`**: system-tier property definitions; `CollectionMeta.relations` with CollectionField fallback and idempotent migration.
- **Derived code relations**: `deriveCodeRelations` / `listRelations` for schema-backed types without persisting mirrors.
- **Shared overlays**: `DefineTypeOptions.sharedRelations` and `PropertyValueSpecification.sharedRelationId` so fields like Task.due and Project.due share one `rel:` id.

## trellis [4.1.2]; 2026-10-27

**Formula parity: `$round` and `$concat` join the frozen core.**

- **`$round(value, decimals = 0)`**: coerces with `Number()` and rounds half up
  at `10^decimals`, matching the kernel `ExprEvaluator`.
- **`$concat(...values)`**: stringifies each value, with `null` and missing
  fields as `''`, matching the kernel.
- **Conformance**: the formula matrix now covers rounding (including the
  default precision) and concatenation (including a missing field), both with
  canonical round-trip.

## trellis [4.1.1]; 2026-10-27

**Location is graph-native; an ADR, not a new property type.**

- **ADR 0063**: location is modeled as a `Place` entity plus role relations and
  numeric `latitude`/`longitude`, never as a `PropertyType`; `core:Event.location`
  stays display text, and geocoding remains an adapter/cache.
- **Supersedes** the unshipped 2026-07-31 graph-native geodata proposal.

## trellis [4.1.0] — 2026-10-15

**Peer wire, forms, and formula core: Iroh-backed pair sync, a form ontology,
and a hardened release pipeline.**

- **Iroh peer wire (ADR 0060)**: `trellis wire` brings pairwise peer sync over
  Iroh, the on-ramp to local-first graph replication that does not depend on the
  relay.
- **Formula core**: the frozen kernel formula core + dialect adapters (ADR 0059,
  TRL-470) graduate to `src/formula` and a `trellis/formula` export (TRL-479).
- **Forms**: the form ontology lands as `trellis/forms` (core + React, Vue,
  Svelte, vanilla).
- **Device provisioning (TRL-455)**: devices mint their own keys, sprite
  authorizations are signed, and private keys are written owner-only.
- **MCP decision capture**: decision traces auto-capture again and honor
  `--path`.
- **Release pipeline**: publish runs from CI only, validates the tarball before
  it ships, and the gate runs on Node 22.
- **Repo hygiene + guard**: scratch artifacts and stale media removed; an
  enforceable sensitive-content scan (PII, secrets, denied paths) now runs on
  pre-commit, pre-push, and CI (TRL-493).

## trellis [4.0.12]; 2026-10-12

**Journal format frozen + agent-lane hardening: a spec'd op envelope, DAG-ready
journals, and derived config refs.**

- **Journal format v0.1 spec + conformance corpus**: `docs/spec/JOURNAL-FORMAT.md`
  pins the op envelope (preimage, hashing, signing, chain + signing policy), with
  an independent zero-dependency validator and reference-minted fixtures. The
  corpus is the compatibility gate for every envelope change.
- **Envelope v2 (`parents[]` DAG)**: `VcsOp` gains `v`/`parents`; hashing,
  signing, and verification dispatch on the op version, so v1 ops stay
  byte-compatible while roots and merges become first-class in journals. Op
  provenance gains `commandId` (ADR-0058).
- **Derived `rootPath` (`@self`)**: `.trellis/config.json` no longer stores a
  literal path (ADR-0013 phase 3): init and import persist `@self`, and `open()`
  migrates legacy literals, so renames and moves can't go stale. `trellis init`
  also recognizes `**/.trellis` gitignore spellings.
- **Platform ontology**: `Repo` + thin `Project` + `Service`; `Integration`
  promoted to a core platform type; `trellis:project` retired (TRL-197, TRL-203).
- **Git bridges**: forge-direct GitHub import, read-only to start (TRL-224);
  git-bug adapter imports `refs/bugs/*` (TRL-200).
- **Agent lanes & guard**: lane-scoped ownership policy exported on
  `trellis/vcs`; `trellis guard` cross-agent file-ownership checks; lane-scoped
  enforcement for host sessions (workstream D); softer lane-promote conflicts.
- **Operator surface**: `trellis cadence --lanes/--dispatch` (TRL-88),
  `builtin:clock` scheduler fact (ADR-0019/0047), agent liveness census
  (ADR-0052), and `trellis/presence` + `trellis/operator` export lifts.
- **Reliability**: crash-safe op-log/issue locks, orphaned-lockfile cleanup,
  worktree bind at the facility root, and a changelog gate in `just publish`.

## trellis [4.0.10]; 2026-09-29

**Operator surface: notes, cycles, cadence, mirrors, and report (ADR 0050).**

- **`trellis note`**: operator-scoped capture (`add` / `list` / `show` / `archive`)
  plus **`note promote`** (note → issue/epic/cycle). Capture is durable and
  commitment-free; promotion is the deliberate act that creates work.
- **`trellis wip`**: derived snapshot: active / queue / shipped / next / cycles / notes.
- **`trellis cycle`**: time-boxed containers with a target date; the deadline lives
  on the container and membership is a link (ADR 0026 d2).
- **`trellis telos`**: strategic roots (`add` / `list` / `show` / `root`); epics
  roll up via `rootedIn` (ADR 0026 d4).
- **`trellis cadence`**: derived due-check (overdue cycles, note triage debt, stale
  mirrors) that now **gates `issue close`** (`--force` to override).
- **`trellis mirror`**: generates a deterministic graph index; `--write` records it
  and `--check` fails when it drifts from the graph.
- **`trellis report`**: derived worklog plus epic→telos rollup.
- **Fix:** downstream `kernel-touch-manifest.json` paths repointed to the current desk
  layout (`docs/`, `studio/`).
- ADR 0050 accepted; notes and the derived operator surface.

## trellis [4.0.7]; 2026-09-26

**Minted FileNode / DirectoryNode ids (TRL-456).**

- **Fix:** path-derived `file:<path>` ids merged distinct files after rename +
  re-add at the original path. `fileAdd` now mints stable ids (`file:f_*`,
  `dir:d_*`) on the op payload; path is a mutable attribute with an EAV index.
- **`resolveFileEntityIdForPath`** / **`ResolverContext.getFileEntityId`** for
  wiki links, chunker, and semantic parsers; legacy `file:<path>` fallback on
  old graphs.
- **Migration:** `docs/migrations/file-entity-ids.md`; replay-compatible, no
  op rewrite required.

## trellis [4.0.6]; 2026-09-26

**Agent profile memory, plan artifact capture, harness CLI, and a shared
terminal format layer for turtleOS shells.**

- **`trellis profile`**: global user profile at `~/.trellis/profile.json` with
  `learn`, `forget`, `set`, `show`, `seed`, and budgeted `profile context` for
  hooks. Learnings inject into `.trellis/agents/AGENTS.md` via
  `formatLearningsMarkdown`. Arm via `TRELLIS_PROFILE_CONTEXT_ARM`
  (`off` | `session` | `pack` | `both`; default `off`).
- **`trellis plan`**: repo-canonical plan artifacts per ADR 0044:
  `origins`, `scaffold`, `capture`, `link` targeting `docs/plans/<issue>-plan.md`
  with IDE provenance (Cursor, Claude, OpenCode, Antigravity, Gemini, Codex).
- **`trellis agent`**: harness run/status surface wired to typed graph tools
  (`get_entity`, `list_entities`) and bootstrap from env.
- **`trellis eval profile-context`**: frozen-corpus runner for profile injection
  experiments (TRL-335).
- **`trellis/format` export**: shared terminal formatters (`formatIssue`,
  `formatEntity`, `ansi`, …) for CLI and embedded shells (turtleOS `tsh`).
- **Context pack**: optional user-profile slice when
  `TRELLIS_PROFILE_CONTEXT_ARM` includes `pack`.
- **MCP**: agent-exec and server paths extended for harness-backed graph reads.
- **`createKernelBackend`**: runtime factory covers sql.js / Bun / better-sqlite3
  selection (WebContainer and turtleOS guests).
- **Tests**: profile/plan CLI suites; milestone tests use isolated temp dirs;
  profile CLI tests shell-quote multi-word arguments.

## trellis [4.0.5]; 2026-09-17

**Re-release of 4.0.4 from the tagged tree.**

The 4.0.4 tarball on npm was published from a stale working copy, so it shipped
none of the changes below and none of 4.0.3's signing work; a regression for
anyone who installed it. 4.0.5 is the `v4.0.4` tag plus the publish-workflow
fix, and `trellis@4.0.4` is deprecated on npm. There are no source changes
beyond the version bump.

- CI: the publish gate runs on Node 22, which the client SDK requires
  (`fs.globSync`, global `WebSocket`).

## trellis [4.0.4]; 2026-09-17

**Provision devices that hold their own keys, finish owner-only key handling,
and restore CI.**

- **`trellis pair provision --public-key <spki> [--label] [--kind sandbox] [--device-id dev_…] [--expires] [--json]`.**
  Registers a device whose key pair was generated on the device (e.g. a sandbox
  VM) and issues a root-signed `DeviceAuthorization`, without the QR
  handshake. The private key never leaves the device. Ops minted there are
  signed `signedBy: <identity>`, `signedWith: <deviceId>` and resolve through
  the registry like any paired device. New `provisionDevice()` and
  `verifyDeviceAuthorization()` exports; new `sandbox` device kind.
- **Sprite provisioning now returns a signed authorization,** so peers other
  than the provisioning machine can verify the delegation (previously registry-only).
- **Fix: `trellis deploy` staged the sprite's device private key at
  `.trellis-deploy/sprite-device.json` with default permissions and never removed
  it.** It is now written 0600, chmodded 0700/0600 on the sprite, and deleted after
  the copy (TRL-455 follow-up).
- **`trellis identity export --out <file>`** writes the identity (which includes the
  private key) to an owner-only file; printing to stdout now warns on stderr.
- Private keys are written owner-only everywhere (TRL-455).
- **Fix: `trellis studio` failed on Windows with "Could not find `turtlecode`".**
  Since 4.0.3 `turtlecode` is an optional peer, so Studio usually falls back to
  `npx turtlecode`; Node cannot spawn `npx.cmd` without a shell on Windows. The
  fallback now spawns through a shell there, matching the skills command.
- **CI installs again.** `@trellis.computer/ui` was a `file:../trellis-ui`
  devDependency that only resolved with a sibling checkout, so every CI, bench,
  smoke, and publish workflow failed at install since 2026-08-30. The two built
  admin UI files are vendored in `src/ui/@trellis.computer/ui/dist` (byte-identical
  to 4.0.3's) and refreshed with `npm run sync:ui`.
- Test: the authority cwd-fallback test no longer assumes the checkout is a
  Trellis repo.

## trellis [4.0.3]; 2026-09-17

**Every locally minted op is signed by the local identity, and a global install
drops from 1.3 GB to 85 MB.**

- **Ops are signed at the engine's single apply path (ADR 0020 / 0032).** With a
  device key or identity on disk, `applyOp` signs every op minted on this
  machine, so peers attribute it by `vcs.signedBy` (a key check) instead of the
  self-asserted `agentId` (ADR 0022 §4 gap). Previously only capability ops
  (grant/zone) were signed; `trellis entity create` and friends wrote unsigned
  `agent:$USER` ops even in repos with an identity. Ops arriving through
  `integrateOps` are marked `foreign` and keep their own envelope. Identity-less
  repos are unchanged.
- **Fix: lane/integration re-mints kept a stale signature.** Re-minting an op onto
  a new `previousHash` preserved `vcs.signature`, which covers `previousHash`, so
  the op no longer verified. The envelope is now dropped and the op re-signed.
- **Fix: signing threw `require is not defined` outside the esbuild bundle.**
  `createPrivateKeyFromDer` called `require('crypto')`, which only worked because
  the bundle injected a shim; tsx and native-ESM runs (the CLI test harness)
  failed as soon as an op was signed. It now uses a static import.
- **`opencode-ai`, `turtlecode`, `@huggingface/transformers`, and
  `@xenova/transformers` are optional peer dependencies.** They were regular or
  optional dependencies, so every install pulled the agent harness, both musl and
  glibc turtlecode backends, and onnxruntime; `npm i -g --omit=optional` did not
  skip them. Measured on ARM64 Linux: 1.3 GB → 85 MB, ~27 s → 7 s. All call sites
  already degrade gracefully: `trellis code` asks to `npm i -g opencode-ai`,
  Studio falls back to `npx turtlecode`, and semantic search asks to install
  `@huggingface/transformers`.

## trellis [4.0.2]; 2026-08-30

**Fixes `trellis sandbox pack` from an installed package, and cuts the sandbox
payload by 70%.**

- **Fix: `sandbox pack` failed with "WebContainer sandbox assets not found
  (index.html)" for every npm install of Trellis.** `resolveSandboxAssetsDir`
  derived its fallback from `import.meta.url`, but esbuild's `--splitting`
  hoists the function into a shared `dist/chunk-*.js`, so it looked for
  `<pkg>/dist/assets` instead of `<pkg>/dist/wc/assets`. Candidates are now
  derived from the caller-supplied package root, which is correct in both the
  repo and installed layouts and immune to bundler chunking. The dev-only
  `src/wc/assets` candidate matched first in every source checkout, which is
  why CI never saw it.
- **Fix: `trellis --version` reported `0.0.0` inside the sandbox.** The
  generated sandbox `package.json` now carries the real Trellis version, making
  sandbox bug reports attributable to a release.
- **Sandbox bootstrap is 25.7 MB → 7.6 MB (1069 → 588 files).** Vendored
  packages now drop unreachable build variants; sql.js shipped 19 MB of asm.js
  fallbacks, debug builds, and Web Worker wrappers that the sandbox can never
  resolve; and `dist` sourcemaps are excluded by default. Escape hatches:
  `trellis sandbox pack --no-prune` and `--sourcemaps`.
- `buildSandboxBootstrap(root, options)` accepts `{ assetsDir, sourcemaps,
  prune }`; the previous positional `assetsDir` string still works.
- **Fix: `trellis@4.0.1` was uninstallable with pnpm and bun.** Runtime
  `dependencies` carried `@trellis.computer/ui: file:../trellis-ui/packages/core`
  even though the admin UI is vendored into `dist/ui/@trellis.computer/ui/dist/`
  at build time. Moved to `devDependencies`; `prepublishOnly` now rejects
  file/link/workspace specifiers in runtime deps.
- **Fix: declare missing runtime deps** (`@tanstack/table-core`, ProseMirror
  packages for `editor` / `table` cores) so `npm run build` succeeds on a clean
  `npm ci` install.
- **Fix: `npm run test` on clean `npm ci`.** `better-sqlite3` was optional peer
  only; not installed by default, breaking 129 kernel/schema tests. Added to
  `devDependencies` for CI and `prepublishOnly`.

## trellis [4.0.1]; 2026-08-30

**WebContainer sandbox (TRL-431–440).**

- **`trellis sandbox serve`**: local dev host (`:4321`) with COOP/COEP headers
  and bootstrap API; browser terminal runs Trellis CLI inside StackBlitz
  WebContainer after `npm run build`.
- **`trellis sandbox pack`**: writes vendored `dist/` + runtime deps to JSON for
  static deploy (Vercel prebuilt path under `apps/wc-sandbox/`).
- Host pre-packs Trellis artifacts and stubs native modules so WebContainer never
  runs in-browser `npm install` (`sql.js` instead of `better-sqlite3`).
- Opt-in CI Playwright e2e (`WC_E2E=1`, `npm run test:wc:e2e`) for WC boot.
- Legacy alias: `npm run test:wc`.

## trellis [4.0.0]; 2026-08-04

**Git is now the sole authority over file bytes. The op-log can no longer write
file state. (ADR 0038)**

The structural bug that caused the `9801056`-class silent revert; `git sync`
materializing stale op-log bytes over newer disk content; is fixed by removing
the second authority entirely, not by adding another guard. Two systems
claiming authority over the same bytes is unsound; someone always forgets to
guard one of the paths. ADR 0038 makes git the only writer of bytes and the
op-log a pure provenance layer that is *incapable* of clobbering disk.

- **`syncIntegrationToGit` commits the working tree as-is** (ADR 0038). No more
  `buildFileStateAtOp` / `materializeToDisk` reconstruction from op-log blobs : 
  it checks out `-B`, `add -A`, and commits the actual bytes on disk. `git sync`
  can never overwrite a newer file with stale op-log state.
- **Non-materializing `vcs:gitSync` annotations.** Each sync records
  `vcs:gitSync { gitCommitHash, gitBranch }` on the causal stream. The op-log
  holds provenance (who/what/why, milestones, decisions, lane lifecycle); never
  byte state. `journalWorkingTreeToOps` is diagnostic-only; sync no longer calls
  it.
- **Promote delivers bytes via git, not replay.** `promoteLane` now runs a git
  branch merge (lane branch → integration) as the byte delivery, then rechains
  annotation ops onto integration. `mergeLaneWorktree` returns
  `merged | up-to-date | failed`; a real conflict aborts before replay.
- **Lane worktrees are git checkouts, not op-log materials.** Entering a lane
  auto-commits the agent's working bytes (`commitWorktree`) onto the lane
  branch; re-entry sees the lane's files from git. `lanes.worktreeBind` gives
  true per-agent isolation; one agent's `revert`/`reset` physically cannot
  touch another's files.

### Breaking changes

- `GitSyncResult.refused` and `reason` are removed; sync never refuses and
  there is no journal catch-up to race. The CLI "refused" branches in `git sync`
  and milestone auto-commit are gone.
- `syncIntegrationToGit` no longer takes `blobResolver`, `integrationOps`, or
  `headOpHash`. `resolveIntegrationHead` was removed from the `git-sync` module.
- `trellis git sync` does **not** journal previously-unjournaled edits; disk
  edits to tracked files now flow through git commits, not file-materializing
  ops.

### Fixes

- **`trellis lane list -p <dir>` resolved from cwd instead of the target.** The
  child `-p` default of `.` shadowed the parent command's `-p`, so `lane list`
  walked up from the shell cwd and reported an empty/mismatched lane set. The
  list action now resolves paths the same way as every other `lane` subcommand.
- workflow-pipeline-primitives test mock brought in line with the real
  `EAVStore` API (`addFacts`/`getLinksByEntity`), and the mock pool emits
  `task:completed` so DAG runs terminate.

## trellis [3.4.0]; 2026-07-24

**Lane ops were unverifiable; criterion removal (TRL-1, TRL-102).**

- **Every op minted inside a lane failed hash verification; fixed (TRL-102).**
  `createVcsOp` hashes `{kind, timestamp, agentId, previousHash, vcs}`, and
  `stampLaneId` then mutated `op.vcs`; *after* the hash was computed. Measured
  on this repo: **1334 of 1334 ops across 27 lane journals failed
  `verifyVcsOpHash`; 1334 of 1334 verified once `vcs.laneId` was removed.** Both
  ingest paths reject on `hash-mismatch`, so lane ops could never have been
  exchanged with a peer; this gated peer sync of agent lanes and any Iroh
  transport work.
- **Lane is now envelope, not identity.** `VcsOp.laneId` is a top-level field,
  outside the preimage by construction. The same semantic op in two lanes now
  hashes identically; required for cross-peer dedup and for cherry-pick not to
  rewrite op identity, both of which set-reconciliation depends on.
- **`vcs.laneId` is retained where it is *subject* data.** `vcs:laneCreate`,
  `vcs:laneDrop` and `vcs:testRun` are *about* a lane, pass `laneId` at mint, and
  keep it hashed; excluding it would collapse `laneCreate lane-A` and
  `laneCreate lane-B` to one identity. Promote paths carry the source lane as
  envelope provenance instead of baking it into a promoted op's hash.
- **Existing journals migrated in place, no hash rewritten.** The stored hashes
  were already correct for lane-free payloads, so migration only relocated the
  field: 0/1334 → **1334/1334 verifying**. Verify-guided; an op was rewritten
  only if it failed verification *and* stripping `laneId` made it pass.
  Integration's 47 subject-role ops were untouched.
- **`VcsOp` envelope vs payload is now explicit.** `vcs` is payload (hashed);
  top-level fields are envelope (not hashed). `facts`/`links` were already used
  this way; `RemoteManager` tags pulled ops with `{e:'op', a:'remote'}` so
  `trellis log --remote` can filter them *without* invalidating the remote's
  hash. Documented rather than discovered.
- **Criterion removal (TRL-1):** `trellis issue ac-rm <id> <index>` and
  `vcs:criterionRemove`. Removal is a **tombstone, not an erasure**: ids are
  minted as `ac-${count+1}`, so deleting the entity would let a later add mint
  the id of a *surviving* criterion (remove ac-2 of 3, next add collides with
  ac-3 and merges into it). Retracted criteria keep their id and are filtered
  from projections.
- **Promote gate now typechecks.** `promote.require` was `["smoke"]`; a single
  VCS test file that cannot see a type break. An agent widened an exported
  interface and the gate waved it through. Added a `check` suite (`npm run
  check`, ~3s); `promote.require` is now `["smoke", "check"]`.
- **`.gitignore`: `.trellis/tests.json` was never actually tracked.** Git cannot
  re-include a file whose parent directory is excluded, so `.trellis/` +
  `!.trellis/tests.json` silently ignored the manifest; the file defining the
  promote gate was unversioned. Now `/.trellis/*` + negation, plus
  `*/**/.trellis/` for stray repos created by running the CLI in a subdirectory
  (which root-anchoring would otherwise have un-ignored).

**Breaking**

- `VcsOp.vcs.laneId` is no longer set on stamped ops; read `VcsOp.laneId`
  instead. Subject ops (`laneCreate`/`laneDrop`/`testRun`) are unchanged.
- New op kind `vcs:criterionRemove`; older readers will not project it.

**Migration:** lane journals in existing repos still carry `vcs.laneId` and will
fail verification until relocated. No hashes change; the stored hash is already
the lane-free one.

**Also in 3.4.0 (kernel / VCS / TML)**

- **Lane promote reliability:** snapshot-head invariant fixes perpetual
  "Integration head moved during promote" on issue-branch closes; coordination
  hard-conflict skip v0.1 for sibling lanes (TRL-301–302, TRL-297–298).
- **Promote == milestone + git:** `trellis milestone --commit` auto-commits on
  integration; promote boundary locked to issue close; cross-agent file ownership
  and lane coherence signals (TRL-117).
- **`trellis lane split`:** open a domain lane without requiring an issue.
- **`trellis doctor`:** probes mutation safety before contested writes.
- **Op log safety:** append-only JSONL mirror; destructive guards; remote sprite
  backup specs (ADR follow-through).
- **TML runtime:** attribute projection on `/tml-lanes`; PeerDriver materializes
  ops and queries with real TQL; Phase 4 vantage shell resolution; slimmer live
  bundles (decompose browser-safe ~5.7 KB).
- **Theme contract Phase C:** fractal vantage + shell morph; unified
  `runtime-theme.css` scrubber hardening (TRL-167/281).
- **Promote gate:** whole-suite check includes query-stress harness; 12 formerly
  skipped CLI tests un-gated and passing.
- **ADR 0022 / 0026:** grants as ops; defaultVisibility floor; issueType as
  field not title prefix.

**In development (not in this release's npm story)**

- **`trellis admin` operator console**: substantial work on `main` (TML
  projections, lane datatable, chrome polish). UI modules are **not yet
  prebundled for global `npm install`**: use a repo checkout for admin. Not
  headline in 3.4.0; kernel/VCS/TML CLI improvements are the ship focus.

## trellis [3.3.0]; 2026-07-14

**Canonical op hashing + op provenance (ADR 0021).** Op hashes are now
verifiable content addresses, and every op records who asserted it.

- **Op hashes were not recomputable; fixed.** The kernel hashed the *caller's*
  payload object while each backend independently reconstructed a
  differently-shaped one to store (`links: []` injected, key order drifting). No
  op in any existing log could be re-derived from storage. `hash` was a
  unique-ish identifier, not a content address. Undetected because nothing ever
  re-verified a kernel op.
- **One serializer:** `core/persist/canonical-op.ts`. Mint (`hashKernelOp`) and
  persist (every backend's `append()`) now go through the same canonicalization;
  the bytes in the `payload` column *are* the hashed bytes.
- **`verifyOpHash(op)`**: new, and did not exist before. Returns
  `{ valid, legacy }`.
- **Preimage is JSON, not `|`-joined.** Closes an injection where
  `agentId="a|b", previousHash="c"` and `agentId="a", previousHash="b|c"`
  produced identical preimages.
- **Op provenance (`actorType` + `origin`, SemType-aligned)** on every op,
  inside the hash; provenance that can be altered without invalidating the hash
  is decoration, not provenance. Resolved per-call
  (`payload ?? ctx ?? kernel default`), because one `TenantPool` kernel serves
  both HTTP and MCP. Wired at every mint site: HTTP, MCP, cron, sync, import,
  agent harness, and the agent plugins.
- **Value-level provenance:** `Fact.meta` (`confidence`, `dataTypeId`,
  `sources`). Rides inside `facts[]`, so it is hash-covered for free.
- **CLI graph writes are `VcsOp`s, not `KernelOp`s**: so kernel provenance
  never covered them. Provenance now rides `VcsPayload` instead, hash-covered
  via `hashVcsOp` with **no preimage change and no migration**. Set per engine
  construction (CLI/MCP/UI/sync/migration/SDK). Covers `vcs:store*` ops; branch,
  file and milestone ops are not yet covered.
- **`VcsMiddleware` deleted.** Never constructed, and written against a contract
  that never existed; `handleOp` is documented as *"can throw to block the
  operation"*, an observe-or-throw chain, so its decomposed ops were silently
  discarded. `engine.ts` already does the same decomposition inline, which is
  the path that actually runs. `DESIGN.md`'s
  `kernel.mutate → VcsMiddleware → decompose` sequence documented a flow that
  was never built and has been corrected.

**Breaking**

- `kernel.mutate(kind, payload)`: `payload.meta` removed (no caller used it),
  `payload.provenance` added.
- `VcsMiddleware` no longer exported from `trellis/vcs`.
- Newly minted kernel ops use preimage v2 and hash differently from v1. **v1 ops
  are grandfathered**: reported `{ valid: true, legacy: true }`, never
  reverified, because their preimages are unrecoverable by construction. Every
  log keeps a permanent unverifiable v1 prefix; this is the bug, not the fix.
- `KernelOp` gains `v` and `provenance`; `Fact` gains optional `meta`.

**Migration:** none required. Existing kernel logs boot and replay unchanged;
existing `ops.json` journals verify unchanged.

## trellis [3.2.6]; 2026-07-11

- **QR pairing (ADR 0020 Phase 1 start):** `trellis pair start|join|approve`
  renders a compact Unicode QR in the terminal (TTY default; `--no-qr` /
  `--qr`). Same OOB payloads as Phase 0; `renderPairingQr` / `encodePairingQr`
  via `uqr`.
- **Sprite relay blobs (ADR 0016):** `startServer({ presenceRelay })` accepts
  full `RealtimeRelayOptions` (including `blobStore`). Sprite deploy entrypoints
  mount
  `presenceRelay: { path: '/rt', blobStore: () => new BlobStore('/home/sprite/trellis-db') }`
  so `/blob` is available on `*.sprites.app` alongside `/rt`.
- **`BlobStore` export:** re-exported from `trellis/server` for deploy
  entrypoints and embedders.
- **Redeploy required:** existing sprites still running a pre-3.2.6 bundle only
  have `/rt`. Re-run `trellis deploy --name <sprite>` (or the app's
  `smoke:deploy`) after publishing this kernel, then point clients at
  `VITE_RELAY_URL=wss://<sprite>.sprites.app/rt` (HTTP `/blob` shares that
  origin).

## trellis [3.2.5]; 2026-07-11

- **Agent coordination (Phase 2):** session-scoped lanes via
  `trellis lane ensure --session <id>`; issue claim lock (`vcs:issueClaim`);
  repo-wide promote mutex (`.trellis/locks/promote.lock`);
  `trellis lane lock-status`, `promote --force-lock`.
- **Git adapter:** `trellis git sync [--push]` mirrors integration → `main` with
  op-log-derived commit messages; auto-sync on `lane promote` when
  `git.syncOnPromote` (default on init).
- **Issue close:** auto-promotes unpromoted lane ops by default (`--no-promote`
  to skip); optional `--push` after close.
- **Init defaults:** every `trellis init` writes `lanes.worktreeBind: true` and
  `git.syncOnPromote: true` in `.trellis/config.json` (no longer gated on `.git`
  existing).
- **Lane watch dashboard:** `trellis lane watch`; SSE live view at `:3939`
  (lanes, claims, promote lock, in-progress issues).
- **Test manifest:** `.trellis/tests.json` seeded on init; `trellis test`,
  `lane promote --require-test`, suite-aware `issue check`.
- **Coordination smoke:** `scripts/trellis-coordination-smoke.mjs` validates
  global Cursor hooks + kernel defaults.
- **Touch manifest:** `docs/kernel-touch-manifest.json` +
  `scripts/sync-downstream.mjs` for create-trellis / docs / turtlecode sync.

## trellis [3.2.4]; 2026-07-08

- Workspace-only coordination wedge (session lanes, git sync, claims); ship as
  **3.2.5** on npm if 3.2.4 was not published.

## trellis [3.2.3]; 2026-06-29

- **Agent handoff protocol (TRL-41 / ADR 0015):** `trellis protocol send`
  records trellis-handoffs YAML envelopes as child issues (`label: message` |
  `label: decision`); `trellis whereami` (+ `checkpoint`) for WAITING / ACTIVE /
  MOVED re-entry.
- **`src/protocol/`:** envelope parse/validate, `isWaitingOnHuman`, lane-aware
  active context.
- **Desk harness:** `templates/trellis-harness/trellis-cli.sh` : 
  `trellis_harness_lane_worktree` / `trellis_harness_edit_root` for session
  hooks when `lanes.worktreeBind` is on.
- **Agent lane worktree bind (W5 / TRL-40):** optional `lanes.worktreeBind` in
  `.trellis/config.json` provisions a per-lane git worktree at
  `.trellis/worktrees/<shortId>/` on `lane create` / `issue start`.
- **`enterLane` materialize:** lane file blobs replay to the bound worktree;
  file watcher rebinds to the worktree root.
- **`dropLane` cleanup:** removes the git worktree when `worktreePath` was
  provisioned.
- **ADR 0014:** git materialization + lane worktrees spec
  (`docs/adr/0014-git-materialization-and-lane-worktrees.md`).

## trellis [3.2.2]; 2026-06-10

- **`trellis db serve` on Node:** preloads the default tenant with sql.js /
  better-sqlite3 before accepting traffic; fixes `create-trellis` scaffolds and
  any `npx trellis db serve` flow that hit
  `SqliteKernelBackend requires the Bun runtime`.
- **`TenantPool.get()` on Node:** fails fast with a preload hint instead of
  attempting `bun:sqlite`.
- **`TRELLIS_BACKEND`:** `sqljs` or `better-sqlite` env override for `db serve`
  and custom hosts (`resolvePoolBackendFromEnv`).
- **Gitignore:** `.trellis-db/`, `.trellis-db.json`, `.trellis-deploy/` at repo
  root.

## trellis [3.2.0]; 2026-06-08

- **Typed realtime SDK:** `trellis/schema`; `defineType`, `entityQuery`,
  `WhereFilter` operators, nested `InferResolvedType`, server
  `hydrateAndResolve` on subscription push.
- **Live client:** `liveEntities` / `liveEntity` in `trellis/client` with
  id-scoped subscriptions (`entityQuery`) instead of full-type scans.
- **Framework hooks:** `trellis/svelte/typed`, `trellis/vue/typed`,
  `trellis/react/typed`; typed `useEntities` / `useEntity` adapters.
- **Studio plugin exports:** `trellis/plugins/plan-approval`,
  `proactive-watcher`, `idea-garden`, `agent-memory` ship in `dist/` for npm
  consumers (Trellis Studio / opencode).
- **Ontology:** idempotent `registerType`; duplicate schema registration
  returns quietly (409 swallowed client-side).
- **Realtime:** explorer graph-nav + collections demos; collab presence session
  lifecycle hardening.

## trellis [3.1.32]; 2026-05-29

- **Agent Lanes (W1–W4):** `trellis lane`; isolated per-agent op journals under
  `.trellis/lanes/`, `create` / `enter` / `leave` / `status` / `diff` /
  `promote` / `drop`.
- **`trellis lane promote`:** replay lane ops onto integration with `--dry-run`,
  `--explain`, and hard/soft/file conflict detection.
- **`trellis issue start`:** auto-creates and enters a lane (opt out with
  `--no-lane`).
- **`TRELLIS_LANE_ID`:** subprocess agents auto-enter the lane via
  `syncEnvLaneFromEnv()`.
- **Lazy replay (W4):** integration materialization cache; `leaveLane` restores
  integration view without full journal replay.
- **`getBranchHeadOpHash`:** latest `headOpHash` fact wins (fixes stale head
  during promote).
- **Op log lock:** configurable timeout via `TRELLIS_OPLOG_LOCK_MS`.

## trellis [3.1.14]; 2026-05-22

- CLI `trellis --version` now reports the real package version from
  `package.json` (was hardcoded `0.1.0`).
- CLI `-p` / cwd resolution walks up to the nearest `.trellis` repo root
  (monorepo subfolders work without passing the root path).
- Clearer "not a repository" errors: show looked-from path, cwd, and `-p` hint.
- `issue create` accepts `--description` as an alias for `--desc`.
- `bin/trellis.mjs` launcher finds Homebrew Bun when Node's `PATH` is minimal
  (`npx trellis` / agent shells).

## trellis [3.1.2]; 2026-05-12

- Fixed `trellis/cms` collection reads for inferred collections whose normalized
  key differs from the stored entity type casing, such as `blogpost` reading
  `BlogPost` entities.
- Added graph-link awareness to CMS entries so reference links such as
  `post --author--> author` appear in `fields` and can be expanded.
- Added `status` fact fallback when `cms_status` is absent, preserving content
  created by agents or lower-level store tools.
- Added shared polling for CMS subscriptions so duplicate subscribers to the
  same collection or entry reuse one poll stream.
- Added `onError` and custom `equals` subscription options.
- Fixed CMS entity pagination to respect the opencode store route's 1000-entity
  page limit.
- Added CMS client/scaffold tests and included them in the default test script.
- Added `directory` support to CMS consumer scaffolds for multi-instance
  opencode routing.

## trellis [3.1.1]; 2026-05-12

- Published the first `trellis/cms` SDK package update after adding scaffold
  helpers.

## trellis [3.1.0]; 2026-05-12

- Added the `trellis/cms` subpath with `createCmsClient`, collection reads,
  entry reads, polling subscriptions, reference expansion, collection discovery,
  and consumer scaffold helpers for vanilla, React, Solid, and Vue.
