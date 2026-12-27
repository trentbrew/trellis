---
title: ADR 0071: Local causality and merge semantics: last writer wins by HLC, recorded forks, visible conflicts
description: Merges are declared per attribute and resolved last-writer-wins by an HLC over the signed timestamp; forks are recorded with parents[], conflicts surfaced, entity deletes are one decision. Amends 0068.
created: 2026-12-21
updated: 2026-12-27
status: proposed
---

# ADR 0071: Local causality and merge semantics: last writer wins by HLC, recorded forks, visible conflicts

**Status:** Proposed
**Date:** 2026-12-21
**Issues:** KRN-521 (decision), TRL-524, TRL-525, KRN-520, KRN-522
**Depends on:** [0068](./0068-substrate-schema-boundary.md) (decision 5, the protocol precondition), [0021](./0021-canonical-op-hashing-and-provenance.md) (preimages, v2 `parents[]`), [0070](./0070-amendment-and-decisions-as-graph-entities.md) (who may amend a declaration)
**Related:** [0069](./0069-declared-vocabularies.md) (declared vocabularies), [0061](./0061-lexicons.md) (lexicons), [0067](./0067-sqlite-backed-materialized-store.md) (SQLite store), [JOURNAL-FORMAT](../spec/JOURNAL-FORMAT.md)
**Amends:** 0068
**View:** [declared cardinality slice](../artifacts/adr-0071-declared-cardinality.html) (built 2026-12-27)
**Supersedes:** nothing
**Superseded by:**

## Context

The integration journal (`.trellis/ops.json`) is meant to be a chain, and it isn't. Several local processes write it: agent hooks spawning `git journal catch-up` after each tool call, the fs watcher, and CLI commands. Each one mints its op from its own in-memory tail. So the journal is a tree of forks flattened into arrival order, and every reader resolves the forks by file position, which nobody chose (KRN-521).

Everything below was measured against this repo's 30,156-op journal with an independent Rust replay (`lab/research/nomic-core`). It reproduces every op hash and matches the TS snapshot fact for fact. A TinyBase replay of the same tree (`lab/research/tinybase-projection`) served as a second opinion.

| Measured | |
| --- | --- |
| Fork points in the `previousHash` tree | 1,329 |
| Unmerged heads | 3,213 |
| `one`-attribute slots where concurrent writes disagree | 954 (today: hidden by file order) |
| Delete racing a re-add of the same value | 55 |
| Stale reads caused by forks | 180 of 182 |
| Files an add-wins merge resurrects, all gone from disk | 23 |
| Typeless "deleted" files left live by `vcs:fileDelete` (TRL-525) | 51 |
| Integration ops promoted from lanes | 1,576, of which 1,554 have lost their signed original |

Three gaps stand behind those numbers:

1. **Merge semantics are undeclared.** The store infers cardinality from data (`eav-store.ts:91`: "many when some entity holds more than one"). Readers take the last value by position (`getIssueFact`). Nothing says what a concurrent write means.
2. **Ops carry read-derived values.** A write records the old value it saw (`oldContentHash`, retract-the-previous-status). A fork turns that into a stale read written down as fact. Under the KRN-520 bulk create, closes it had already observed read as backlog.
3. **Stamps have no authority.** File position is an artifact. The fold needs an order every peer derives identically from the bytes.

## Decision

### 1. Merge semantics are declared on attribute entities

Each attribute declares its cardinality, `one` or `many`, on its attribute entity (Datomic-style, as ADR 0069 does for vocabularies). Nothing is inferred from data. Resolution is per value cell, `(e, a, v)`, last writer wins by stamp, *delete included*:

- an assert makes the cell present, and a retract leaves a tombstone. The later stamp wins either way.
- for a `one` attribute, an assert also hides every value stamped before it.
- the result is the same in every arrival order. Cells take maxima of a total order, so any two replicas with the same ops read the same state.

Changing an attribute's declaration is an amendment and goes through ADR 0070's authority rule.

### 2. The stamp is a hybrid logical clock over the op's signed timestamp

```
hlc(op) = max(op.timestamp, 1 + max(hlc(parent) for each parent))
order   = (hlc, op hash, fact position in the op)
```

- **The writer's clock is the input, but it can't move an op backwards.** An op always outranks everything it observed, so a slow clock is bumped. 61 existing ops need this.
- **The stamp is derivable from bytes already on disk.** `timestamp` is in the hash preimage of both envelope versions, so signatures cover it. No field is added and no op is re-encoded.
- **A clock far in the future makes the op wait locally,** and it becomes admissible once the reader's clock catches up. It is never rejected, so validity stays a function of the op and its past. (TinyBase's default 300 s skew cap silently drops such writes.)
- **A pure Lamport counter was measured and rejected.** It trusts no clock, but it ranks by chain depth: in the 26 `lastModified` races where the two clocks disagree, Lamport keeps the *older* value every time.

### 3. Forks are recorded, not prevented (option B)

New ops use the v2 envelope's `parents[]` (JOURNAL-FORMAT §6). An op names every head its writer actually observed. A fork is normal, and a writer that has observed several heads merges them simply by citing them all. No special merge op is needed, because merging is the fold in decision 1.

- **Option A** (re-derive under the append lock) is rejected. It only keeps the chain linear if the whole read-modify-write runs inside the lock, which the watcher's disk scans and agent hooks can't guarantee. And it would record causality the writer never had.
- **Option A′** (journal on SQLite transactions, ADR 0067) is *permitted* as a local optimization, since it gives fewer forks and cheaper folds. Correctness doesn't depend on it.

### 4. Ops carry facts, not reads (option C)

A write to a `one` attribute asserts the new value and needs no old value, because decision 1 hides what it replaced. Read-derived fields (`oldContentHash`, "retract the status I saw") become optional provenance that the fold doesn't consume. That removes the stale-read class, whatever forks happen. This is the first concrete step on ADR 0068 decision 5's exit (TRL-108 finding 3), and it is the amendment to 0068: projections may stop emitting read-derived retracts for declared `one` attributes without a lockstep migration, because the fold no longer needs them.

### 5. Conflicts are surfaced, not hidden

Per `one` slot a reader can see its *heads*: writes no later write observed. A head the resolved state contradicts is a loser, and a slot with losers is a conflict. Readers get the value plus the writes it overrode, and any write that observed every head resolves the conflict.

- **Two forks writing the same value are not a conflict.** A re-ingest asserts `type: FileNode` twice.
- **A delete of `a` beside a rename to `b` is not a conflict.** Both drop `a`.
- **A delete racing a re-add of the same value is a conflict,** and the later stamp wins. All 55 real cases go to the delete.

`trellis issue show` and the operator views render losers next to the value (TRL-215 shows `in_progress over {queue}`) instead of choosing silently.

### 6. Deleting an entity is one decision

An entity tombstone hides every cell of the entity stamped before it, including attributes the deleting code never names (TRL-525). A later write re-creates the entity. A concurrent write stamped after the delete keeps the entity alive and is reported as a *revive*, not left as a silent half-entity. Deleting needs authority over every attribute the entity has live (ADR 0070), so a tombstone can't be used to delete what the author couldn't retract.

### 7. History is not rewritten

Existing ops stay as they are: signatures cover `previousHash`. Readers fold the existing `previousHash` tree with the derived HLC. The 954 conflicts it holds are surfaced under decision 5, and nothing is repaired by appending fabricated causality.

- **Lane promote keeps its order semantics.** A promoted op is a new write on integration, and the HLC already places it after its integration parent. Folding the 22 recoverable promoted ops at their original lane time gives a byte-identical state.
- **What promote loses is provenance:** the author's time and signature, now gone for 1,554 ops. New promoted ops carry their source op's hash inside the hashed payload. The unhashed envelope `laneId` (TRL-102) can't carry it.

## Replay under the chosen semantics (KRN-521, criterion 3)

Folding the current journal under decisions 1, 2, 6 and 7: HLC, recorded `previousHash` causality, and an entity delete per `vcs:fileDelete`. This is `cargo run --release --bin tree` in `lab/research/nomic-core`, policy `hlc+del`.

| Against today's reads (file order) | |
| --- | --- |
| `(e, a)` reads compared | 53,182 |
| Reads that change | **161**, all of them TRL-525 orphans: 51 files × `lastModified`/`size`, 48 `contentHash`, 11 `language`. No status, title or other read changes |
| Conflicts now visible | 954 (status 52, including TRL-215 and TRL-293) |
| Delete races | 55, all won by the delete |
| Files live | 4,298, identical to today. The add-wins alternative would resurrect 23, all gone from disk |
| Tombstones kept | 22,124, beside 53,185 live triples |

Today's file-order reads differ from the TS store on 5 more reads, all known TS bugs: 4 stale `size` values from position-keeping no-op adds, and TRL-293's `claimedAt`, which `issueClose` retracts only for the latest claim.

## Alternatives considered

| Option | Why not |
| ------ | ------- |
| Observed-remove (a concurrent add always wins) | Measured wrong: resurrects 23 files, all gone from disk. Concurrent re-adds here are stale-snapshot noise, and the delete is the truth. |
| Lamport stamps (trust no clock) | Measured wrong where time matters: keeps the older `lastModified` in 26 of 26 disagreements. |
| A: re-derive under the append lock | Can't cover the watcher and the hooks' reads, and records causality nobody observed. |
| Multi-value registers only, no resolution | Readers need *a* value. Surfacing losers beside the winner gives both. |
| TinyBase `MergeableStore` as the library | Its semantics are adopted here. Its sync would own the stamps, contradicting "Trellis owns semantics, Iroh moves bytes", and it drops writes beyond a clock-skew cap. Kept as the reference implementation. |

## Consequences

### Positive

- **Every replica with the same ops reads the same state,** and that state is defined without reference to file order.
- **The stale-read class stops at the source,** for any attribute declared `one`.
- **Conflicts become data an operator can see and resolve,** instead of an accident of arrival order.
- **Nothing in the existing journal changes,** and only 161 reads move, all of them leaks today's projection already gets wrong.

### Negative / tradeoffs

- **Tombstones are 42% of cells.** Dropping them needs a causal-stability point: a stamp every peer has passed. That's hard with peers that stay offline.
- **A writer with a fast clock wins concurrent races** until its clock is no longer ahead. The local wait bounds how far ahead it can be, but not by much.
- **`decompose()` changes** to stop emitting read-derived retracts and to emit entity deletes, so `INTEGRATION_SNAPSHOT_VERSION` must be bumped (TRL-524, TRL-525).
- **The overloaded `status` attribute** (Issue, Criterion, AgentLane, TestRun) can't be declared `one` with one vocabulary until per-type declarations land (KRN-522, ADR 0069).

### Follow-ups

- [x] Update `docs/adr/README.md` index
- [ ] Kernel read path: HLC-ordered fold over the recorded tree, with `losers` exposed to `issue show` and the operator views
- [ ] Writers mint v2 ops with `parents[]` = observed heads
- [ ] Declared cardinality on attribute entities. Decompose stops emitting read-derived retracts for declared `one` attributes
- [ ] Entity tombstone in decompose and the store (TRL-525 option b)
- [x] Promoted ops carry their source op hash in the hashed payload
- [ ] Snapshot keyed on (tail, projection fingerprint), saved only from a full fold (TRL-524)
- [ ] Tombstone compaction: define causal stability

## Addenda

<!-- Append dated notes here. Do not rewrite accepted decision text above. -->

### 2026-12-21: first slices landed

- `b247905`: `src/vcs/causal-fold.ts` reads the journal under decisions 1, 2, 3 and 5. It is read-only, and `trellis issue show` lists the concurrent writes each value overrode. It matches the Rust replay exactly on this repo: 954 conflicts, 52 of them on `status`. The kernel read path does not use it yet.
- `b490d12` (TRL-524): the integration snapshot is saved only when the store held the journal through the prior tail and the append added exactly one op; otherwise the store is rebuilt. This is the "saved only from a full fold" half of that follow-up. Keying the snapshot on a projection fingerprint is still open, and the version is now 4.
- `c92a9df` (TRL-525): decision 6 in today's file-order store. `vcs:fileDelete` emits an entity tombstone through one shared apply path, and the causal fold honours it. On a full replay, untyped files go from 51 to 0.

### 2026-12-27: promoted ops keep their source op

Lane promote writes `vcs.promotedFrom`: the source op's hash, timestamp, parent(s) and signature fields, which are exactly what the rechain replaces. This goes further than the hash alone, which would name an original that nobody has once the lane journal is gone. `sourceOpOf` (`src/vcs/lane-promote.ts`) rebuilds the signed original from the promoted op, and the ordinary hash and signature checks apply to it. Lane journals therefore no longer need keeping for provenance.

It covers ops promoted from now on. The 1,554 already lost stay lost. Nothing checks it at ingest or shows it in the CLI yet.

### 2026-12-27: issue fields replace instead of accumulate (#39)

First slice of decision 1 in today's file-order store. Setting an issue's title, description, priority, labels, assignee or pause note clears every value it held (`clearAttributes` in `decompose`), without naming the old one. Before this, setting a field back to an earlier value was ignored. Snapshot version 5. On the turtleos journal all 441 issues read the same as before.

Then the same for a file's `contentHash`, `size`, `language` and `lastModified`, and a criterion's `lastOutput` and `lastRunAt` (version 6). On the turtleos journal that corrected 8 file sizes, changed no other existing reading, and dropped 4,914 superseded facts. `headOpHash` on branches still accumulates; its reader uses the op log.

### 2026-12-27 (built): one table declares cardinality for kernel ops

Built. This is the next slice of decision 1, replacing the field-by-field fixes above. `src/vcs/attributes.ts` holds the table; `decompose` applies it once at the end, keeps each op's last value for a `one` attribute, and no longer names old values or calls `setField`. Kernel facts are typed `KernelFact` with an attribute drawn from the table, so an undeclared kernel attribute does not compile. The integration snapshot version is 7.

**The problem.** The store keeps every value an attribute was ever given unless the code that writes it remembers to clear the old one. `decompose` writes about 78 attributes and each case has to remember separately. Forgetting is silent: #39 and the 8 wrong file sizes raised no error.

**The rule.**

1. **One table.** `src/vcs/attributes.ts` maps each attribute a kernel op writes to `one` or `many`. `one` means a new value replaces what is there. `many` means values collect until retracted.
2. **Applied once, at the end of `decompose`.** For each `one` attribute an op asserts, `decompose` adds the clear itself and keeps the op's last value. `setField` and the hand-written retracts of old values go away. `decompose` stays pure, so the snapshot, live writes and the parity gate all see the same thing.
3. **Decided by op kind and attribute name, never by reading the store.** An entity's type isn't always known when an op is folded, so a rule that looked it up could give different answers in different arrival orders. No attribute needs a different cardinality per type today. `status` can be `one` now: its overload is about which *values* are allowed, which is still KRN-522.
4. **An undeclared kernel attribute doesn't compile.** Kernel cases may only assert names in the table. That is what ends the bug class; the table alone wouldn't.
5. **Generic store writes are left alone.** `vcs:storeAssert` carries attributes Trellis doesn't own. Adding a second value with `addStoreFact` keeps both, as today. Letting a workspace declare its own is a later slice, on attribute entities under ADR 0070's authority rule.
6. **`causal-fold.ts` reads the same table** instead of its own list, which called `labels` multi-valued although it is stored as one joined value. Conflicting label edits now show up as conflicts.

**Measured** on the turtleos journal (25,994 ops) after the change, against the previous version 6 source:

| | Version 6 | Declared |
| --- | --- | --- |
| Current readings that change | | **0** |
| Facts held | 57,316 | 43,913 |
| Full replay (median of 5) | 89 ms | 189 ms |

The parity gate (`nomic-core` `target/release/fold`) exits 0 on the same journal and snapshot. The 1 remaining extra fact is a generic store write to `createdAt` that the table deliberately leaves alone. The only readings that move are for a reader taking the *oldest* value: 25 branch heads, and the 9 old criteria whose ids collided before TRL-73.

**Doesn't cover.** Which of two concurrent writes wins is still file order until the HLC fold is the read path. Links aren't covered. Neither are two facts written straight to the store without an op: a milestone's `affectsFile` and an issue's `durationMs`.

**Answered.** (a) Generic writes stay as they are. (b) `labels` is `one`, as stored. (c) Ships with the pending release.
