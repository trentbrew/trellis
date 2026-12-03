# ADR 0067: SQLite-backed materialized fact store for low-RAM hub hosting

**Status:** Proposed for the materialized store. Tactical mitigations shipped
2026-12-03 in `d840d47` — see [Shipped](#shipped-tactical-mitigations-d840d47-2026-12-03).  
**Date:** 2026-12-03  
**Depends on:** [0008](./0008-store-op-decomposition.md) (op decomposition), [0047](./0047-datalog-logic-layer.md) (datalog query engine)  
**Impacted components:** shipped in `d840d47`: `src/core/store/eav-store.ts`, `src/core/persist/sqlite-backend.ts`. Proposed only: `src/core/kernel/trellis-kernel.ts`, `src/core/persist/better-sqlite-backend.ts`, `src/core/query/engine.ts`

## Context

`TrellisKernel` currently materializes the entire graph in an in-memory `EAVStore` (`src/core/store/eav-store.ts`) on `boot()`, loading the latest JSON blob from `snapshots` and replaying subsequent `ops`.

Observed on a production `trellis-hub` instance (`~115.8k` ops):
- `trellis-hub.service` consumed **1.1 GB** cgroup memory (**2.6 GB** peak, **256.9 MB** swap / **575.9 MB** swap peak).
- Process RSS + swap was **~380 MB** (`~296 MB` private dirty JS/Bun heap) due to holding all `Fact` objects and three nested `Map<string, Map<string, ...>>` indexes (`eavIndex`, `aevIndex`, `aveIndex`) in JavaScriptCore heap.
- `default.sqlite` grew to **2.26 GB** (`1.82 GB` in `snapshots` across **104** unpruned 27–29 MB JSON rows, plus `336.6 MB` in `ops`).
- `JSON.stringify` on `checkpoint()` and `JSON.parse` on `boot()` allocate hundreds of megabytes of transient strings/objects, driving the **2.6 GB** memory peak.

Tactical mitigations (pruning `snapshots` to the latest 2 rows, bounding SQLite `cache_size`, compacting `deleteFacts` tombstones, and storing singleton index entries without `Set<number>` allocations) reduce the spike and JS heap overhead, but the fundamental bottleneck remains: **duplicating the entire SQLite-persisted graph in JS heap.**

## Shipped tactical mitigations (`d840d47`, 2026-12-03)

These landed on `main` before this ADR is accepted. Each reduces the peak or the
disk growth; none of them removes the JS-heap duplication this ADR is about.

| Mitigation | Where | Effect |
| --- | --- | --- |
| Snapshot retention | `saveSnapshot()` — `src/core/persist/sqlite-backend.ts` | Keeps the newest **2** rows; insert + prune in one transaction |
| SQLite bounds | `init()` — same file | `cache_size=-16384` (16 MB page cache), `mmap_size=0`, `busy_timeout=5000` |
| Singleton index buckets | `IndexBucket` — `src/core/store/eav-store.ts` | No `Set<number>` until a second fact shares the same key |
| Slot recycling | `deleteFacts()` + `freeIndices` | Deleted slots are reused; the array stops growing with edit churn |

Measured on the live hub: `default.sqlite` **2.26 GB → 477 MB** after pruning to 2
rows and `VACUUM`; startup cgroup peak **2.6 GB → 1.72 GB**; early steady state
**181 MB → 75 MB**.

### Kernel-visible behaviour changes

`src/core/kernel/trellis-kernel.ts` is **not modified**, but it consumes these
contracts on every read and write. Anything that depends on the old behaviour has
to change deliberately.

1. **Snapshot retention is now 2.** `TrellisKernel.checkpoint()` rotates instead
   of appending. Safe because `boot()` reads only `loadLatestSnapshot()` and
   `timeTravel()` replays raw ops — no path reads a historical snapshot.
   **Scope: Bun only.** `BetterSqliteKernelBackend` (Node / better-sqlite3) is a
   separate implementation and still appends every snapshot.
2. **`getStats().totalFacts` counts live facts**, excluding tombstones left by
   `deleteFacts`. It previously returned the backing-array length and over-counted
   by one per deleted fact. Consumed by `src/ui/server.ts` stats panels.
3. **`getAllFacts()` and `snapshot()` are not chronological** once a freed slot is
   reused: a newer fact can precede an older surviving one. Index reads
   (`getFactsByEntity` / `ByAttribute` / `ByValue`) stay chronological.
   `exportGraph()` is unaffected (it uses `getAllFacts()` only to build an ID set);
   CLI fact dumps print in backing-array order.

Pinned by `test/core/eav-store-contracts.test.ts` (all runners) and
`test/core/sqlite-snapshot-retention.test.ts` (`bun test` only; skips under Node).
Change the tests, the JSDoc, and the CHANGELOG together, or not at all.

## Decision

### 1. Extract a `FactStore` interface

Extract the read/write surface used by `TrellisKernel` and the Datalog `QueryEngine` into a minimal `FactStore` interface:
- Mutations: `addFacts`, `deleteFacts`, `addLinks`, `deleteLinks`
- Reads: `getFactsByEntity`, `getFactsByAttribute`, `getFactsByValue`, `getLinksByEntity`, `getLinksByAttribute`, `getLinksByEntityAndAttribute`, `getAllFacts`, `getAllLinks`, `describeAttributes`, `getStats`

`EAVStore` remains the default in-memory implementation for browsers, WebContainers (`sql.js`), tests, and `timeTravel()`.

### 2. Materialize `facts` and `links` directly in SQLite

For `SqliteKernelBackend` (`bun:sqlite`) and `BetterSqliteKernelBackend`, add materialized tables in the same SQLite database:

```sql
CREATE TABLE IF NOT EXISTS facts (
  e TEXT NOT NULL,
  a TEXT NOT NULL,
  v_key TEXT NOT NULL,
  v_json TEXT NOT NULL,
  meta_json TEXT,
  PRIMARY KEY (e, a, v_key)
);
CREATE INDEX IF NOT EXISTS idx_facts_a_e ON facts(a, e);
CREATE INDEX IF NOT EXISTS idx_facts_a_v ON facts(a, v_key);

CREATE TABLE IF NOT EXISTS links (
  e1 TEXT NOT NULL,
  a TEXT NOT NULL,
  e2 TEXT NOT NULL,
  PRIMARY KEY (e1, a, e2)
);
CREATE INDEX IF NOT EXISTS idx_links_e2_a ON links(e2, a);
CREATE INDEX IF NOT EXISTS idx_links_a ON links(a);

CREATE TABLE IF NOT EXISTS materialized_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_op_hash TEXT
);
```

### 3. Transactional append + O(1) boot

- `TrellisKernel.mutate()` applies the op's `deleteFacts`, `deleteLinks`, `facts`, `links` to the `facts`/`links` tables and updates `materialized_meta.last_op_hash` **in the same SQLite transaction** as `INSERT INTO ops`.
- On `boot()`, if `materialized_meta.last_op_hash` matches the tail of `ops`, boot is **O(1)** with zero `ops` replay and zero `JSON.parse` of snapshots. If `materialized_meta` is behind or missing (existing DBs), replay only ops after `last_op_hash` (or all `ops` once on migration) in batches.
- `snapshots` is no longer written by `TenantPool` when using a SQLite-materialized store.

### 4. `timeTravel()` and `getStore()`

- `timeTravel(opHash)` continues to replay into a fresh ephemeral `EAVStore` on demand.
- Callers of `getStore()` receive the `FactStore` interface; any caller assuming `EAVStore` internals is migrated to `FactStore` methods.

## Consequences

- **Steady-state RAM:** Drops from ~380 MB+ JS heap to a bounded SQLite page cache (e.g. `PRAGMA cache_size = -16384`, 16 MB) plus Bun baseline (~40–60 MB).
- **Boot time & peak RAM:** Eliminates the multi-hundred-MB `JSON.parse` spike and O(N) index rebuild on `trellis-hub` startup.
- **Query latency:** Point lookups (`getFactsByEntity`, `getFactsByValue`) become indexed SQLite queries (~10–50 µs in `bun:sqlite`) instead of in-memory `Map` lookups (~1 µs). Datalog joins over hot attributes should be benchmarked; if needed, a small bounded LRU entity cache can sit in front of `SqliteFactStore`.
- **Migration:** Existing `default.sqlite` files without `facts`/`links` tables auto-materialize once on first boot from the latest snapshot (if present) + tail ops, then drop/prune `snapshots`.
