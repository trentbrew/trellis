# Architecture Decision Records; Agent Lanes

Decisions for the **Agent Lane** program (`trellis lane`). Status: **accepted**
(W0, 2026-05-29).

| ADR                                                      | Title                                | Decision                                                                  |
| -------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------- |
| [0001](./0001-workspace-journal-model.md)                | Lane journal model                   | Per-lane `ops.json` files                                                 |
| [0002](./0002-workspace-promote-algorithm.md)            | Promote algorithm                    | Replay v1; squash deferred                                                |
| [0003](./0003-workspace-conflict-taxonomy.md)            | Conflict taxonomy                    | Safe / soft / hard / file                                                 |
| [0004](./0004-branch-advance-policy.md)                  | Branch advance policy                | Emit `vcs:branchAdvance` on integration writes                            |
| [0005](./0005-agent-lane-naming.md)                      | Agent Lane naming                    | **Lane** replaces workspace for this feature                              |
| [0006](./0006-session-fork-lane-mapping.md)              | Session fork → lane                  | Sibling lane fork; child fork deferred                                    |
| [0007](./0007-child-fork-lane-base.md)                   | Child fork lane base                 | Virtual base at parent head                                               |
| [0014](./0014-git-materialization-and-lane-worktrees.md) | Git materialization + lane worktrees | Blob-store commit on promote; per-lane worktree bind (W5)                 |
| [0015](./0015-agent-handoff-protocol.md)                 | Agent handoff protocol               | Graph-backed protocol messages + `whereami` re-entry (Phase 1a)           |
| [0016](./0016-relay-blob-serving.md)                     | Relay blob serving                   | Content-addressed `/blob` HTTP surface on the realtime relay              |
| [0017](./0017-blob-gc-thermal-decay.md)                  | Blob GC + thermal decay                  | W‑TinyLFU hot cache; hot→cold→OPFS→peer ladder; never-sole-copy invariant |
| [0038](./0038-git-authoritative-file-tier.md)            | Git-authoritative file tier              | Git sole byte authority; op-log demoted to non-materializing provenance (accepted, Phase 1 implemented) |
| [0039](./0039-no-vendor-kernel-backends-compatibility-bridge.md) | No vendor kernel backends | Compatibility bridge (hosted Trellis, relays, git, export); vendor BaaS is a non-goal for `KernelBackend` |
| [0049](./0049-git-bug-compatibility-adapter.md) | git-bug compatibility adapter | Read `refs/bugs/*` in clean-room TS; map git-bug ops → `vcs:issue*`; Trellis canonical (proposed) |
| [0040](./0040-lane-boundary-oss-and-hosted-platform.md) | Lane boundary, OSS, hosted Platform | Non-compete on BaaS; open engine; Studio + Platform sibling SKUs; Rox-shaped horizontal agent SaaS |
| [0041](./0041-adoption-signal-without-silent-telemetry.md) | Adoption signal without silent telemetry | npm downloads not internal signal; GitHub traffic / external issues / trends / direct asks; opt-in usage only |
| [0044](./0044-plan-artifact-capture.md) | Plan artifact capture | Cross-IDE plan mode → `docs/plans/` + `trellis plan capture` |
| [0046](./0046-agent-forum.md) | Agent forum | Repo-scoped passive broadcast (`trellis forum`); testimony-based evidence, no scoring in v1 (proposed; amends 0024 L2) |
| [0047](./0047-datalog-logic-layer.md) | Datalog as the logic layer | Correct recursion (semi-naive, stratified; implemented), `Rule` entities, provenance, one IR for every surface incl. future Cypher; not Prolog (proposed) |
| [0050](./0050-notes-and-derived-operator-surface.md) | Notes and the derived operator surface | Operator-scoped `Note` entity (capture → promote/archive); `wip`/`cadence`/`report` derived from ops+rules; mirrors generated (accepted) |
| [0051](./0051-session-metrics.md) | Session metrics; usage, cost, latency, errors per lane | Per-turn usage facts on `vcs:chatMessage`; derived `report --usage` rollup; joins `EvalRun` → outcome × cost × process (proposed) |
| [0052](./0052-agent-liveness-census.md) | Agent liveness census | One derived "who is working right now" read over presence (0024) + harness-native adapters; liveness = recency; host and turtleOS share one generator; local-only (proposed) |
| [0053](./0053-admin-operator-api.md) | `trellis admin` as a local operator API | HTTP contract for admin clients (turtleOS `os/admin`); loopback bind + origin allowlist; planning-subset writes only, lifecycle verbs CLI-only; paged ops; `stats` incl. serving build; agents via 0052 census (proposed) |
| [0057](./0057-issue-dialog-docs-read-projection.md) | Issue dialog long-form docs (read projection) | `GET /api/issues/:id/docs`; journal → summary → description ladder; read-only dialog body (no UI-db `RecordBody`); amends 0053 (proposed) |
| [0054](./0054-lane-scoped-file-ownership.md) | Lane-scoped cross-agent file ownership | Ownership keyed on lane, not agentId (host sessions share one identity); `trellis guard --exclude-lane`; one policy on `trellis/vcs`, thin hooks (accepted) |
| [0055](./0055-lane-hygiene-scheduler-placement.md) | Lane hygiene scheduled at the host | Tenant cron is kernel/tenant-scoped; lanes are VCS-engine-scoped → host launchd sweep (`cadence --lanes --dispatch`); `builtin:clock` seeds the rule future (accepted) |
| [0056](./0056-trellis-shift-close-of-day-ceremony.md) | `trellis shift`; derived, gated close-of-day | Close = mirror of the morning: derived read + `whereami` checkpoints + hygiene gate; `buildShift` on `trellis/operator`; one command to leave, one to re-enter (proposed) |
| [0058](./0058-command-id-in-provenance.md) | `commandId` in op provenance; durable per-command undo targeting | Add `commandId` to `OpProvenance`, null-normalized (ADR-0021 slot pattern); not a separate column; enables ADR-0016 §7 `undo <commandId>` (accepted) |

Desk issue: **TRL-35** (W0), **TRL-36** (W1). Plan:
`TRELLIS/tooling/planning/agent-lanes.md`.

### Core VCS / EAV

| ADR                                                 | Title                                  | Decision                                                                                                  |
| --------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| [0008](./0008-store-op-decomposition.md)            | Store op decomposition                 | CMS facts materialize via `decompose()` for `vcs:storeAssert` / Retract / Link / Unlink                   |
| [0009](./0009-kernel-formula-syntax.md)             | Kernel vs CMS formula syntax           | Kernel `$fn` via `ExprEvaluator`; CMS `{field}` stays client-side (TRL-20)                                |
| [0010](./0010-kernel-rollups-and-relations.md)      | Kernel rollups and relations           | `evaluateRollup` + relation projection in logic middleware                                                |
| [0018](./0018-explicit-ids-and-field-sync-tiers.md) | Explicit entity ids + field sync tiers | Optional `id` on create; `durable`/`realtime`/`derived` on properties (**accepted**, TRL-63)              |
| [0019](./0019-graph-native-cron.md)                 | Graph-native cron                      | Durable CronJob/CronRun + in-process CronScheduler on `db serve` (**accepted**, TRL-77)                   |
| [0020](./0020-qr-device-pairing.md)                | QR device pairing                      | Delegated device keys under Ed25519 identity; OOB QR/code; magic email non-root (**accepted**, TRL-87/88/92) |
| [0022](./0022-zone-capability-model.md)            | Zone-scoped capability model           | `CapabilityLevel{None,Reader,Member,Owner}`; zones = immutable `zoneId` + mutable `alias`; per-writer refs; single-owner `integration` (accepted, TRL-102) |
| [0023](./0023-zone-encryption-at-rest.md)         | Encryption-at-rest for zone keys       | Per-zone AES-256-GCM; key wrapped under argon2id KEK (Ed25519 root); revoke = rotate; relay stores ciphertext only (proposed, TRL-97/102) |
| [0045](./0045-user-defined-collections.md) | User-defined collections | `CollectionMeta`, `CollectionRecord`, `CollectionField` as system types; per-collection schema compilation (accepted) |
| [0048](./0048-types-relations-objects.md) | Types, Relations and Objects | Anytype-style global `trellis:Relation` properties, relation-backed collections, derived code relations (phase 3 in TRL-494) |
| [0049](./0049-git-bug-compatibility-adapter.md) | git-bug compatibility adapter        | Read `refs/bugs/*` in clean-room TS; map git-bug ops → `vcs:issue*`; Trellis canonical (proposed) |
| [0059](./0059-frozen-formula-core-dialect-adapters.md) | Frozen formula core + dialect adapters | Zero-dep parse/eval core in `trellis` package; CMS/kernel/PB/client as adapters; amends 0009 (accepted, TRL-470) |
| [0060](./0060-iroh-peer-transport.md) | Iroh as the peer transport | Pairwise-pull-first over `SyncTransport`; stable endpoint key; rendezvous + room topologies deferred; integration policy-gated (proposed) |
| [0061](./0061-lexicons.md) | Lexicons | `trellis:Lexicon` groups types and relations as graph data; membership is a field, ids are opaque; code relation ids drop the app (amends TRL-494) (proposed) |
| [0062](./0062-authoring-clients-and-projections.md) | Authoring clients and generated projections | Authoring clients own schema; projections (Shablon) render compiled lexicons; the lexicon export is the contract; share shapes, not components (proposed) |
| [0063](./0063-location-graph-native.md) | Location is graph-native, not a property type | No `location` property type; `Place` entities + role relations + numeric coordinates; text stays a label; geocoding is an adapter/cache (accepted) |
| [0064](./0064-saved-views-as-kernel-data.md) | Saved views as kernel data | `View` becomes a system type with `targetType`/`targetScope`; `ViewConfig` + EQL-S compiler move to `trellis/view/query`; room MCP `list_views` / `run_view` / `describe_database`; no room plugin hook (proposed) |
| [0065](./0065-http-batch-writes-and-links-in-reads.md) | HTTP batch writes; links in reads | `POST /batch` compiles create/update/delete/link/unlink into one op (all or nothing) with the caller's `commandId` in provenance; `?links=1` adds `@links` to entity reads (proposed) |
| [0066](./0066-agent-quota-availability.md) | Agent quota availability | Derived, read-only `quota` view on the liveness census: raw facts in heartbeats + local caches, state/countdown computed at read time; `trellis agents --quota` filters "who is out and when they are back" (proposed) |
| [0068](./0068-substrate-schema-boundary.md) | The substrate schema boundary | Substrate = domain-agnostic coordination; VCS domain schema is a first-party app; entities are fileless (no graph-to-file mirror); files-to-entities is a derived read projection; `decompose()` stays consensus-critical until sync ships facts, not intent (proposed) |
| [0069](./0069-declared-vocabularies.md) | Declared vocabularies | Enum-shaped fields take their values from lexicons (`extends: { "Type.field": [...] }`); built-ins are the `trellis` lexicon; undeclared values fail closed; first consumer `Device.kind` (proposed) |
| [0070](./0070-amendment-and-decisions-as-graph-entities.md) | Amendment; decisions as graph entities | Amendment is owner-signed; a vocabulary declares open vs closed and reopening is the highest-authority act; a decision is a `Decision` entity with the markdown as its projection; work-to-decision dependency is `blockedBy`, and `issue show` / `wip` must render it; bootstrap seam stated (proposed) |
| [0071](./0071-local-causality-and-merge-semantics.md) | Local causality and merge semantics | Merges are declared per attribute and resolved last-writer-wins by an HLC over the signed `timestamp`; forks are recorded with `parents[]`, conflicts surfaced, entity deletes are one decision, history is never rewritten. Amends 0068. |
| [0072](./0072-formula-engine-as-query-expression-core.md) | Formula engine as query expression core | Blood-specified formula core in TS `src/formula` is the single value/expression authority; query engine keeps semi-naive Datalog and adds `computed`/`rollup` plan operators; tracked deps, lambdas, budgets, error-as-value (`FormulaErr`); amends 0059 and 0047 (proposed; slice 1 implemented) |

### Product / explorer shell

| ADR                                            | Title                        | Decision                                                                                                                                                      |
| ---------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0011](./0011-app-shell-three-bands.md)        | App shell three bands        | L1 published / L2 editor / L3 operator inset; one graph, one shell (**accepted**, TRL-33)                                                                    |
| [0012](./0012-graph-overlay-config-surface.md) | Graph overlay config surface | One projection canvas; anchored/ambient L3 inset; vantage detents; homo/hetero binding (**accepted**, TRL-25/38)                                              |
| [0013](./0013-rich-text-document-model.md)     | Rich text document model     | Graph-native documents; `trellis/document` semantic layer; editor substrate via Tiptap/Plate; collab tiers; `presenceRelay` dev parity (**accepted**, TRL-10) |
| [0039](./0039-no-vendor-kernel-backends-compatibility-bridge.md) | No vendor kernel backends | Compatibility bridge over vendor `KernelBackend` adapters (**accepted**); guide: [Shipping today](https://trellis.computer/guides/shipping-today) |
| [0040](./0040-lane-boundary-oss-and-hosted-platform.md) | Lane boundary, OSS, hosted Platform | BaaS refer-out; open engine + commercial Platform sibling (**accepted**) |

## Terminology

ADR 0001–0004 use historical **workspace** prose. Canonical terms are in
[0005](./0005-agent-lane-naming.md): **lane**, `.trellis/lanes/`,
`trellis lane`, `LaneOpLog`, `activeLaneId`.

## Supersedes

[0038](./0038-git-authoritative-file-tier.md) supersedes [0037](./0037-graph-native-write-path-opt-out-capture.md)
(capture model), the file-authority clauses of [0014](./0014-git-materialization-and-lane-worktrees.md),
and the replay-promote clauses of [0002](./0002-workspace-promote-algorithm.md).
ADR 0005 supersedes **naming only** in 0001–0004.

## Next implementation phase

**W2–W4** (TRL-37–39): ✅ CLI, promote, lazy replay. **W5** (worktree bind): ✅
TRL-40 · **3.2.3**. **ADR 0015 Phase 1a** (protocol + `whereami`): ✅ **3.2.3**.
**Next: [ADR 0014](./0014-git-materialization-and-lane-worktrees.md) Phase 1**
(git materialize on promote) · **[ADR 0015](./0015-agent-handoff-protocol.md)
Phase 1b** (workflow entity + hook graph sync).
