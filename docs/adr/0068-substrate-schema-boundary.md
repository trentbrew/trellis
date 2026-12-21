---
title: ADR 0068: The substrate schema boundary
description: A capability is substrate only if it is domain-agnostic and needed to coordinate; VCS is the kernel's first-party app, entities are not files, and files-to-entities is a derived read projection.
created: 2026-11-08
updated: 2026-11-08
status: proposed
---

# ADR 0068: The substrate schema boundary

**Status:** Proposed
**Date:** 2026-11-08
**Issues:** TRL-317 (kernel vs UI vs types; parent, queued 107d), TRL-334 (full-state sync spec), KRN-518 (proposal), KRN-519 (ADR ingest spec)
**Depends on:** [0008](./0008-store-op-decomposition.md) (op decomposition), [0038](./0038-git-authoritative-file-tier.md) (git-authoritative file tier), [0040](./0040-lane-boundary-oss-and-hosted-platform.md) (lane boundary, engine lane)
**Related:** [0044](./0044-plan-artifact-capture.md), [0048](./0048-types-relations-objects.md), [0057](./0057-issue-dialog-docs-read-projection.md), [0059](./0059-frozen-formula-core-dialect-adapters.md), [0061](./0061-lexicons.md), [0062](./0062-authoring-clients-and-projections.md), [0064](./0064-saved-views-as-kernel-data.md); [`docs/planning/trl-108-op-stream-findings.md`](../planning/trl-108-op-stream-findings.md) (finding 3)
**Amends:** [0008](./0008-store-op-decomposition.md) (scopes materialization to the VCS-to-EAV adapter), [0040](./0040-lane-boundary-oss-and-hosted-platform.md) (splits the engine's VCS lane into coordination substrate and first-party app schema)
**Supersedes:** nothing

## Context

Two questions arrived separately and turned out to be the same question:

1. Should kernel entities generate files? (`trellis issue doc`, ADRs)
2. Should TrellisVCS have been an extension or app built on the kernel?

Both ask where the substrate ends and domain schema begins. Today the answer is accidental, and it differs by direction:

| Capability | Where it lives today | How it got there |
| --- | --- | --- |
| Causal op-log, EAV store, signing, sync, snapshots, EQL-S | Kernel | Correct: every app needs them to coordinate |
| Issues, milestones, decisions | Kernel, as `vcs:` op kinds decomposed by a 42-case switch (`src/vcs/decompose.ts:121`) | VCS arrived first |
| File bytes | Git, not the op-log ([0038](./0038-git-authoritative-file-tier.md):49) | 0038 amputated it after the dual-SSoT clobber |
| Entities | Facts only; fileless | Correct, but undocumented |
| ADRs, docs | Git files, invisible to the graph | Not yet ingested |
| Full-state sync frames | Interfaces only; room core defers them to the daemon (`src/sync/room-core.ts:184`) | TRL-334 stalled at scaffolding |

Two engines make the seam visible: `TrellisVcsEngine` (JSONL `.trellis/ops.json`, `VcsOp`, `integration-snapshot.json`) and `TrellisKernel` (SQLite `kernel.db`, `KernelOp`, EQL-S). The CLI prefers the VCS-integrated store inside a VCS repo, so the kernel path is exercised mostly outside one. The bridge is an unchecked cast, `kernelToVcsOp(op) => op as unknown as VcsOp` (`src/sync/sqlite-ops-reader.ts:19`).

The cost is already proven twice:

- Welding a file tier to the op-log produced silent byte clobbering; 0038 had to amputate it.
- Because `decompose()` runs at read time and is covered only by the op hash, not by a schema version, two peers on different kernel versions can derive different state from identical signed ops and neither can detect it (`docs/planning/trl-108-op-stream-findings.md`, finding 3). A mapping change is a distributed protocol migration, not a refactor.

Every new domain now re-asks the question: [0048](./0048-types-relations-objects.md) (types and relations as graph data), [0061](./0061-lexicons.md), [0064](./0064-saved-views-as-kernel-data.md), and KRN-515/516 all move app concepts into kernel data. VCS is the one domain that never got retrofitted, so its schema still *is* the substrate's schema.

## Decision

### 1. The substrate test

A capability belongs to the substrate iff both hold:

- **Coordination:** more than one domain needs it to coordinate state, sync, or provenance.
- **Domain-agnostic:** it can be specified without naming a domain's nouns (no "issue", "milestone", "file", "lane").

Apply it:

| Substrate | First-party app schema |
| --- | --- |
| Causal op-log, EAV store, signing (0021), sync, snapshots-as-cache, EQL-S | Issue/milestone/decision/checkpoint payloads |
| Lanes, promote, branch advance, checkpoints as coordination | File-byte tier (already app/git, 0038) |
| Type/relation/lexicon/view definitions (0048, 0061, 0064) | VCS command vocabulary and ceremony |

Lanes pass the test: every authoring surface needs to coordinate writers, and "lane" names no domain concept. Issue payloads fail: a notes app does not need `vcs:issueCreate`.

### 2. Entities are fileless; no entity-to-file generation

The kernel does not maintain a per-entity file mirror. Markdown written for an entity is one of two things, and they must not be confused:

- **Template/ephemeral scaffold.** Created once by a CLI command, owned by the human afterwards, never overwritten, never read back as authority. `trellis issue doc` already does this and refuses to overwrite (`src/vcs/issue-doc.ts:91`).
- **Derived read projection.** Machine-owned, regenerated, read-only. `docs/INDEX.md` and `GET /api/issues/:id/docs` (0057) are this.

Read-only export (JSON dumps, generated indexes) is a projection, not a mirror. A *writable* mirror of graph state is the 0038 fault line reopened with facts instead of bytes. It is out of scope permanently.

### 3. Files-to-entities is one-way and derived

Git remains the authority for prose: ADRs, specs, plans, READMEs. That does not mean prose is invisible to the kernel. Structured file facts may be ingested **at read time** as derived entities and edges:

- An ADR header (`Status`, `Date`, `Issues`, `Depends on`, `Supersedes`) becomes an `adr:` entity plus relations to issues, decisions, and other ADRs.
- `docs/INDEX.md` becomes a projection of those facts, not a frontmatter parser whose `status || 'draft'` default (`scripts/docs-index.mjs:63`) currently marks accepted ADRs draft while their headers say Accepted.
- Ingest is rebuildable from the files, cannot write back, and is allowed to be incomplete. Same contract as 0057's read projection.

This ADR decides the direction only; the ADR entity schema and ingest spec are a follow-up.

### 4. VCS is the kernel's first-party app, not the substrate

The coordination primitives stay below the line. The domain schema moves above it:

- New domains write through `TrellisKernel.mutate()` and kernel ops, not by minting new `vcs:` kinds.
- `decompose()` becomes a registered adapter table, one entry per op kind, with byte-identical outputs and a parity guard. The goal is a seam, not different behavior.
- No new VCS-specific machinery is added below the line: no new op families, no new engine. This does not migrate existing CMS writes through `vcs:store*`; that is the Tier 2 change this ADR explicitly does not authorize.
- `VcsOp` history, signatures, and `integration-snapshot.json` are permanent wire compatibility. This ADR does not authorize a rewrite, a re-encode, or a replay migration. Because the op hash covers intent and not derived state, the existing log cannot be re-derived under a changed mapping without invalidating every historical signature.

### 5. The protocol precondition

`decompose()` remains consensus-critical until sync carries derived facts, not authoring intent. TRL-108 finding 3 states the exit: shipping decomposed payloads "eliminates the class outright: the facts *are* the payload, the hash covers the actual delta." Only then does the mapping become a local authoring convenience that can version freely. Any mapping change before that is a lockstep protocol migration and needs its own ADR.

This ADR does not choose between client-side materialization (TRL-334) and shipping facts. It only says the schema boundary decision must not deepen the current coupling while that choice is open.

## Consequences

- **New domains stop inheriting VCS shapes.** Schema arrives as kernel entities; `vcs:` stops growing.
- **Docs become queryable without a second authority.** ADR status, supersedes, and issue links stop being prose that only a frontmatter regex can read.
- **No graph-to-file mirror.** The 0038 clobber class stays closed.
- **Compatibility debt is named, not hidden.** The unchecked `KernelOp` to `VcsOp` cast and the two-engine state persist until a kernel-op write path is exercised inside VCS repos. This ADR fixes direction; it does not promise a retrofit.
- **The adapter table is cosmetic for safety.** It improves reviewability and testability but does not reduce protocol risk. Only decision 5 does.
- **TRL-334 is orthogonal.** Full-state sync frames do not remove `decompose()` from the consensus path; shipping facts does. TRL-334 should not be treated as the fix for this.

## Alternatives considered

- **Rewrite VCS as an extension.** Rejected. ~29.4k signed ops, 42 op kinds, 118 importer files, 107 lanes, 85 branches, and a snapshot valid only for the decompose that built it. Months of lockstep migration for an outcome this boundary achieves incrementally.
- **Generate files per entity.** Rejected. Reopens 0038 and separates authority from the facts.
- **Make ADRs kernel entities first, files after.** Rejected. Git review is the ADR workflow; moving authority to the graph would trade a working review surface for symmetry.
- **Do nothing.** Rejected. TRL-317 has been queued 107 days and every new domain (0048, 0061, 0064) repeats the weld.

## Follow-ups

- TRL-317: write `docs/architecture/kernel-ui-types.md` with decision 1 as its boundary.
- Adapter table and parity guard for `decompose()`: byte-identical outputs, per-kind tests, no behavior change.
- ADR ingest: read-time `adr:` records, relations, and a generated `docs/INDEX.md`; spec filed as KRN-519 ([`docs/specs/adr-ingest-read-projection.md`](../specs/adr-ingest-read-projection.md)).
- Facts-not-intent sync: the prerequisite for any mapping change; tie to TRL-108 finding 3.
- `indexExistingFiles`: stop emitting byte-authority `vcs:fileAdd`/`Modify`/`Delete` for workspace indexing and move to the non-materializing `vcs:fileNote` that 0038 specifies (unpaid debt from 0038 Phase 1).
