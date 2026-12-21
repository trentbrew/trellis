---
title: ADR 0070: Amendment: who may amend a rule or a value, and decisions as graph entities
description: Amendment is owner-signed; vocabularies declare open or closed; a decision is a graph entity with its markdown as the projection, and work depends on it through blockedBy.
created: 2026-12-21
updated: 2026-12-21
status: proposed
---

# ADR 0070: Amendment: who may amend a rule or a value, and decisions as graph entities

**Status:** Proposed
**Date:** 2026-12-21
**Issues:** KRN-523 (implementation), KRN-521, KRN-522, KRN-518
**Depends on:** [0068](./0068-substrate-schema-boundary.md) (substrate test, decision 5), [0047](./0047-datalog-logic-layer.md) (rules as graph data), [0069](./0069-declared-vocabularies.md) (declared vocabularies)
**Related:** [0061](./0061-lexicons.md) (lexicons), [0064](./0064-saved-views-as-kernel-data.md) (views), [0050](./0050-notes-and-derived-operator-surface.md) (derived reads), [0052](./0052-agent-liveness-census.md) (one generator)
**Supersedes:** nothing
**Superseded by:**

## Context

Three open questions in this repository are the same question wearing different clothes.

| Where it appears | How it is phrased |
| --- | --- |
| ADR 0069, "Not covered" | "Who may amend a vocabulary... That amendment rule is the missing nomic 'referee', and it needs its own ADR." |
| KRN-521 (stamp authority) | If the op log stays authoritative, stamps must derive from signed ops; if a mergeable store's sync reconciles writers, its state becomes authoritative. Which one may amend the register? |
| KRN-522 (the lexicon check) | A closed vocabulary rejects an unknown value, but who may add a value, and is closure itself amendable? |

Each is a question about authority over the ruleset. None of them can be answered inside the ADR that raises it, because the answer is what grants an ADR its force. That is why they compound: every new rule-shaped decision waits on the referee, and the referee waits on a decision about decisions.

**This ADR is the bootstrap.** It is the one decision written by hand, in markdown, by a human, and it says what happens to every decision after it. A constitutional rule cannot admit itself; there is no prior ruleset to admit it under. `nomic-core` already models this honestly: the genesis op is admitted unconditionally because it *is* the first ruleset (`crates/core/src/log.rs`). This ADR plays that role. After it, amendment is data and the markdown is a projection.

### The evidence that this is a UX problem, not a rules problem

The primitives for graph-backed decisions already exist and are nearly unused. Measured 2026-12-21 against the live repo:

| | |
| --- | --- |
| ADR files in `docs/adr/` | 69 |
| ADRs still `Proposed` | 29 |
| ADRs carrying a prose `**Depends on:**` line | 34 |
| Numeric ADR cross-references across those files | 1,096 |
| Issues in the graph with `blockedBy` links | **1** (and it is `closed`) |
| Open issues whose acceptance criteria name an ADR decision | 8 |
| `trellis adr` command | does not exist |
| `trellis issue show` rendering of `blockedBy` / `blocks` | both render, `Blocked by:` and `Blocking:` (verified 2026-12-21) |
| `trellis wip` rendering of blocked issues | **none**: filtered out of `next`, no section of its own |

So there are 34 declared dependencies and 1,096 cross-references living in prose, and exactly one machine-readable edge in the whole graph. The 8 issues that cannot proceed until an ADR lands are indistinguishable from the 349 that can. The edge machinery is not the gap: `issue show` already renders both directions, and `blockedBy` has a reverse index. The gaps are that **nothing writes the edge**, **`wip` silently drops it**, and **there is no read for decisions at all**. `buildWip` filters blocked issues out of `next` (`src/operator/wip.ts:74`) and the renderer has no section for them (`src/cli/index.ts:5196`), so a blocked issue is not shown as blocked, it is absent from the list of things to do next. That is a UX failure before it is a modeling failure: the system knows the fact, can display it on demand, and never puts it where a person looks for what to do.

The rules layer is not the bottleneck. There is no authority model to build before the debt is visible; there is a missing write, a missing read, and a missing verb.

## Decision

### 1. Amendment authority is owner-signed, and closure is a property of the vocabulary

A rule or a vocabulary is amended by an op from an owner-signing key. Concretely:

- Every `rule/*` and `attr/*` fact already routes through `Rule::Amend` in `nomic-core` (an amender allowlist). That gate becomes the graph-level equivalent: an `Amendment` fact is admitted only from an author listed on the target's `amendableBy`.
- A vocabulary declares `lexicon/closed`. Closed means "an unknown value is refused"; open means "an unknown value is `Pending` until some peer declares it." This is the distinction KRN-522 measured: one closed vocabulary on one attribute catches exactly the five `open` issues, while an open one defers instead of lying.
- **Closure is itself amendable, and amending closure is the highest-authority act in the system.** Reopening a closed vocabulary is how a domain grows; it must be owner-signed and it must be visible as an amendment, not as an edit.

This is deliberately minimal. It does not add a rule language, a policy engine, or a voting scheme. It names one signer and one boolean.

### 2. A decision is a graph entity; markdown is its projection

An ADR is an entity of type `Decision` with a stable id (`decision:0070`), carrying `status`, `date`, `supersedes`, `supersededBy`, `dependsOn` (links), and `amends` (links to the rules or vocabularies it changes). The markdown file in `docs/adr/` is a generated projection of that entity, exactly as `docs/INDEX.md` and the ADR table are already generated.

- `vcs:decisionRecord` and the `Decision` type already exist (`src/decisions/index.ts`), and `relatedTo` links already materialize. This ADR reuses them rather than introducing a second decision concept. The existing type is tool-trace shaped; this adds the ADR-shaped attributes rather than replacing it.
- **The entity is authoritative once this ADR is accepted. Until then, markdown is.** That is the bootstrap seam, stated explicitly so no one has to guess which copy wins during the transition.
- Supersession is an edge, not a prose sentence. `Superseded by: 0064` becomes `decision:0064 supersedes decision:0051`, and the reverse index is a query.

### 3. Dependency between work and decisions is `blockedBy`, and it must be visible

- An issue that cannot proceed until a decision lands gets a `blockedBy` link to the decision entity. No new relation. The existing `blockedBy` already has a reverse index (`blockedByReverse`, `src/vcs/issue.ts:293`) and a sort key (`src/cli/views.ts:74`).
- **`trellis issue show` already renders `Blocked by:` and `Blocking:`.** Keep it; the gap is that nothing writes the edge (one edge in the whole graph) and that `wip` does not surface it.
- **`trellis wip` must report a `blocked` section** rather than filtering blocked issues into invisibility. A blocked item is a thing to surface with its blocker named, not a thing to omit.
- **A new `trellis adr` verb** lists decisions with status and dependency edges, and `trellis adr show <n>` answers "what does this unblock, and what blocks it" without reading 1,096 prose cross-references.

### 4. What this ADR deliberately does not build

No `ADR`-specific lifecycle engine, no amendment protocol beyond "owner-signed," no resolver, no voting, no automatic supersession detection. The measured need is three edges (depends, supersedes, amends), one boolean (closed), one signer, and three read surfaces. Anything more is the same over-build the meaning-lexicon sketch made and KRN-522 caught: a semantic layer over data that needed one closed vocabulary and one visible edge.

If the graph-backed version later needs more, the edges will say which part. That is the point of making them visible first.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| **A. Owner-signed amendment, decisions as entities (chosen)** | Reuses `decisionRecord`, `blockedBy`, `Decision`; one signer, one boolean; bootstrap is explicit | Markdown and graph coexist during transition; needs a generator for the projection | Smallest thing that answers all three open questions at once |
| B. Keep ADRs as markdown, add only `blockedBy` edges | No new entity type, no generator; fixes invisibility today | Leaves authority unanswered; prose cross-references stay unqueryable; the 8 blocked issues still need hand-maintained links | Fixes the symptom (visibility) but not the compounding cause (no authority model) |
| C. Full decision-lifecycle subsystem | Complete model, supports future policy needs | A second kernel; nothing measured needs it; repeats the over-build pattern | Violates 0068's substrate test: it names a domain (decisions) rather than a primitive |
| D. Leave it; rely on convention and prose | Zero cost now | 34 prose dependencies and 1 machine edge is the result of exactly this | Status quo is the failure mode being fixed |

## Consequences

### Positive

- The three compounding questions (0069's referee, KRN-521's stamp authority, KRN-522's vocabulary closure) get one answer instead of three ADRs that would each have to restate it.
- "What is waiting on a decision?" becomes a query. Today it is a grep across 1,096 references.
- Blocked work becomes visible in `wip` and `issue show`, which is the UX fix independent of any modeling change.
- The bootstrap seam is written down, so the transition from markdown-authoritative to entity-authoritative is a stated date, not an accident.

### Negative / tradeoffs

- Two sources of truth during the transition. Mitigated by stating the seam explicitly in decision 2, and by generating markdown from the entity once accepted.
- An owner-signing key is a single point of authority. That is intentional for a solo-founded system; it is also the thing most likely to need revisiting if a second maintainer appears.
- `vcs:decisionRecord`'s current shape is tool-trace oriented and will need ADR-shaped attributes. That is additive, but it is schema work in a kernel that KRN-521 says is already mid-decision about schema authority.

### Follow-ups

- [ ] Update `docs/adr/README.md` index and the generated ADR table
- [ ] File KRN-523 with acceptance criteria for the three read surfaces (`adr`, `issue show` blocked, `wip` blocked)
- [ ] Link the 8 open issues that name an ADR decision as their blocker, so the dependency is measured rather than asserted
- [ ] Decide KRN-521's stamp authority under decision 1, rather than as a separate ADR
- [ ] Amend 0069 to carry the open/closed distinction from decision 1
- [ ] Public docs drift if the `adr` verb is user-facing (`just docs-drift-record` on desk)

## Addenda

<!-- Append dated notes here. Do not rewrite accepted decision text above. -->
