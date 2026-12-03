# ADR 0067: SQLite-backed materialized fact store for low-RAM hub hosting

**Status:** Proposed  
**Date:** 2026-12-03  
**Depends on:** [0008](./0008-store-op-decomposition.md) (op decomposition), [0047](./0047-datalog-logic-layer.md) (datalog query engine)  
**Impacted components:** `src/core/store/eav-store.ts`, `src/core/kernel/trellis-kernel.ts`, `src/core/persist/sqlite-backend.ts`, `src/core/persist/better-sqlite-backend.ts`, `src/core/query/engine.ts`

## Context

`TrellisKernel` currently materializes the entire graph in an in-memory `EAVStore` (`src/core/store/eav-store.ts`) on `boot()`, loading the latest JSON blob from `snapshots` and replaying subsequent `ops`.

Observed on a production `trellis-hub` instance (`~115.8k` ops):
- `trellis-hub.service` consumed **1.1 GB** cgroup memory (**2.6 GB** peak, **256.9 MB** swap / **575.9 MB** swap peak).
- Process RSS + swap was **~380 MB** (`~296 MB` private dirty JS/Bun heap) due to holding all `Fact` objects and three nested `Map<string, Map<string, ...>>` indexes (`eavIndex`, `aevIndex`, `aveIndex`) in JavaScriptCore heap.
- `default.sqlite` grew to **2.1 GB** (`1,712 MB` in `snapshots` across 103 unpruned ~27 MB JSON rows, plus `383.5 MB` in `ops`).
- `JSON.stringify` on `checkpoint()` and `JSON.parse` on `boot()` allocate hundreds of megabytes of transient strings/objects, driving the **2.6 GB** memory peak.

Tactical mitigations (pruning `snapshots` to the latest 2 rows, bounding SQLite `cache_size`, compacting `deleteFacts` tombstones, and storing singleton index entries without `Set<number>` allocations) reduce the spike and JS heap overhead, but the fundamental bottleneck remains: **duplicating the entire SQLite-persisted graph in JS heap.**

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
