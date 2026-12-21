---
title: "Spec: ADR ingest read projection"
description: Parse docs/adr headers into derived ADR records and edges; expose read-only via CLI and operator API; generate INDEX rows from those facts; zero ops.
created: 2026-11-08
updated: 2026-11-08
status: draft
---

# Spec: ADR ingest read projection

**Status:** Draft (ready for review)
**Date:** 2026-11-08
**Proposal:** KRN-518 (ADR 0068)
**Spec issue:** KRN-519
**ADR:** [0068-substrate-schema-boundary](../adr/0068-substrate-schema-boundary.md) (Proposed)
**Labels:** `spec`, `docs`, `substrate`
**Repo:** trellis-node

---

## 1. Intent

ADR 0068 decision 3: files stay git-authoritative, and structured file facts are
ingested **at read time** as derived records and edges. This spec implements the
first slice, ADRs only:

- Parse `docs/adr/*.md` headers into `AdrRecord` and `AdrEdge` values.
- Expose them through a read-only CLI and operator HTTP endpoint.
- Generate `docs/INDEX.md` ADR rows from the parsed status, not from
  frontmatter with a `status || 'draft'` fallback.

The parser writes nothing: no ops, no EAV facts, no files, no graph
registration. It is a projection, rebuildable from the files at any time.

## 2. Non-goals (v1)

- Writing `vcs:` or `KernelOp` ops; registering ADR facts in `EAVStore`.
- EQL-S queryability for ADR entities (gated slice 4; see §9).
- Editing ADRs from the UI; generating or regenerating ADR files.
- Body wiki-link and issue-ref extraction. v1 parses the header block only.
- Unifying issue docs, plans, or other docs spines (TRL-369/370).
- Replacing `scripts/docs-index.mjs` for non-ADR docs.
- Multi-repo ADR federation.

## 3. Architecture

```mermaid
flowchart LR
  files[docs/adr/*.md<br/>git-authoritative] --> parser[parseAdrDoc<br/>pure]
  parser --> index[readAdrIndex<br/>stat cache]
  index --> cli[trellis docs adr-index]
  index --> http[GET /api/repo/docs/adrs]
  cli --> docsIndex[scripts/docs-index.mjs]
  cli --> agent[agents / CI --check]
  http --> admin[turtle-admin doc browser]
```

| Layer | File | Change |
| --- | --- | --- |
| Parser | `src/vcs/adr-index.ts` (new) | `parseAdrDoc`, `readAdrIndex`, types, diagnostics |
| CLI | `src/cli/index.ts` | `trellis docs adr-index [--json] [--check] [--strict]` |
| Script | `scripts/docs-index.mjs` | ADR rows from parser; `--check`; `--root` |
| API | `src/ui/lanes-dashboard.ts` | `GET /api/repo/docs/adrs[/:id]` |
| Tests | `test/docs/adr-index.test.ts` (new), `test/ui/repo-docs-adr.test.ts` (new) | fixtures, determinism, no-write |

## 4. Source of truth and precedence

Files are authoritative. The parser never writes.

Within a file, precedence is:

1. **ADR header block**: `**Field:** value` lines after the H1 and before the
   first `##` heading. Canonical for ADR fields: `Status`, `Date`, `Issues`,
   `Depends on`, `Related`, `Amends`, `Supersedes`, `Superseded by`.
2. **YAML frontmatter**: generic contract fields (`title`, `description`,
   `created`, `updated`, `status`). Fallback only.
3. **H1** for the title.
4. **Filename** for number and slug.

Rules:

- Header `Status` wins over frontmatter `status`. A mismatch emits
  `status-conflict` (warning) with both raw values.
- A missing status is `unknown`, never `draft`. Emits `missing-status`.
- Multi-line header fields are supported by continuation: a non-empty line that
  does not start a new `**Field:**` belongs to the previous field. This is
  required by ADR 0040's wrapped `Depends on` list.
- Empty values (`**Superseded by:** :`) normalize to `null`.

## 5. Model

```ts
export type AdrStatus =
  | 'proposed' | 'accepted' | 'deprecated' | 'superseded' | 'unknown';

export type AdrRelationKind =
  | 'dependsOn' | 'relatedTo' | 'amends' | 'supersedes'
  | 'supersededBy' | 'tracksIssue';

export interface AdrDiagnostic {
  code:
    | 'unparseable-file' | 'missing-status' | 'unknown-status'
    | 'status-conflict' | 'duplicate-id' | 'dangling-ref'
    | 'self-reference' | 'invalid-date';
  severity: 'error' | 'warning';
  relPath: string;
  message: string;
}

export interface AdrRecord {
  id: string;              // adr:0068
  number: number;          // 65
  slug: string;            // substrate-schema-boundary
  relPath: string;         // docs/adr/0068-substrate-schema-boundary.md
  title: string;
  status: AdrStatus;
  statusRaw: string | null;
  date: string | null;     // YYYY-MM-DD
  issues: string[];        // issue:TRL-317, issue:KRN-518
  diagnostics: AdrDiagnostic[];
}

export interface AdrEdge {
  from: string;            // adr:0068
  kind: AdrRelationKind;   // dependsOn | relatedTo | amends | supersedes | supersededBy | tracksIssue
  to: string;              // adr:0008 | issue:TRL-317
  source: 'field' | 'inferred';
}

export interface AdrIndex {
  adrs: AdrRecord[];
  edges: AdrEdge[];
  diagnostics: AdrDiagnostic[];
}
```

### 5.1 Identity

- File must match `^(\d{4})-([a-z0-9][a-z0-9-]*)\.md$`.
- `id = adr:<NNNN>` (zero-padded, stable).
- `README.md` and non-matching files in `docs/adr/` are skipped, not errors.
- Duplicate numbers emit `duplicate-id` (error). Deterministic winner is the
  lexicographically first `relPath`; the others still parse and carry
  `duplicateOf` in their diagnostics message.

### 5.2 Status and date

- Normalize case-insensitively; `"Accepted (Phase 1 implemented, ...)"` means
  `accepted`. First status token decides.
- Recognized: `proposed`, `accepted`, `deprecated`, `superseded`. Anything else
  is `unknown` plus `unknown-status` (warning).
- `Date` takes the first `YYYY-MM-DD` in the field. Invalid date emits
  `invalid-date` (warning) and yields `null`.

### 5.3 Relations

- ADR targets: markdown links whose basename matches `^(\d{4})-`, plus
  `ADR <NNNN>` tokens. Targets become `adr:<NNNN>`.
- Issue targets: `/\b(?:TRL|KRN)-\d+\b/g` in any header field. Targets become
  `issue:<ID>`.
- Field mapping: `Depends on` to `dependsOn`, `Related` to `relatedTo`,
  `Amends` to `amends`, `Supersedes` to `supersedes`, `Superseded by` to
  `supersededBy`, `Issues` to `tracksIssue`.
- Reverse inference: every explicit `A supersedes B` adds `B supersededBy A`
  (`source: 'inferred'`) when not explicitly present.
- Dangling ADR target emits `dangling-ref` (warning). Issue targets are not
  resolved offline; resolution belongs to consumers with graph access.
- Self targets emit `self-reference` (warning) and are dropped.

## 6. Read path

`readAdrIndex(rootPath, opts?)`:

- Lists `docs/adr/*.md` via `readdirSync` (sorted). Optional `opts.files`
  overrides the list for callers that already have a tracked set.
- Reads through the existing confined helper (`readRepoDocFile`) with a 64 KiB
  header cap; path escape, symlink escape, and non-`docs/` paths are rejected
  by that helper.
- Stat cache, per root: key `relPath + ':' + mtimeMs + ':' + size`. Rebuild only
  the changed records. No persistence, no watch, no TTL.
- Output is deterministic: `adrs` by `number`, then `relPath`; `edges` by
  `(from, kind, to)`; `diagnostics` by `(severity, code, relPath)`. No
  timestamps in the payload.

Parsing must emit zero filesystem writes. The test asserts this with a
before/after hash of `.trellis/ops.json` and a directory write snapshot.

## 7. Surfaces

### 7.1 CLI

```bash
trellis docs adr-index            # human table: id, status, date, title, warnings
trellis docs adr-index --json     # { adrs, edges, diagnostics } to stdout only
trellis docs adr-index --check    # exit 1 on error diagnostics; warnings to stderr
trellis docs adr-index --strict   # --check, but warnings also fail
```

`--json` prints only the JSON document to stdout. Human logs and warnings go to
stderr, so callers can parse stdout.

### 7.2 `scripts/docs-index.mjs`

Prerequisite (current state): the script throws before writing because
`llms.txt` has no `<!-- docs-index:start -->` / `<!-- docs-index:end -->`
markers around `## Primary documents`. Slice 2 adds the markers once, so the
script is runnable again; the alternative (skipping llms output) would leave a
silently divergent generator, which is the failure mode this spec removes.

- Invoke `node --import tsx src/cli/index.ts docs adr-index --json` from the repo
  root and use the result for every row under `docs/adr/`.
- Do not fall back to frontmatter or `draft` if the CLI fails. Exit non-zero:
  a stale index is better than a silently wrong one.
- Add `--check`: render `docs/INDEX.md`, the `llms.txt` primary-documents block,
  and `docs/devlog/README.md` in memory, compare with disk, exit 1 on any diff.
  Default remains write.
- Add `--root <path>` for tests and alternate checkouts. Default is the current
  repo root resolution.
- Generated prose must not reintroduce em dashes (kernel docs dropped them in
  commit `0a3c092`); the INDEX header and table output are plain text.
- Non-ADR docs keep their current behavior in v1. Their `draft` fallback is
  tracked separately (TRL-369/370), not fixed here.

### 7.3 Operator API

Add to `src/ui/lanes-dashboard.ts`, next to the existing `/api/repo/docs`
routes:

```text
GET /api/repo/docs/adrs          -> 200 { adrs, edges, diagnostics }
GET /api/repo/docs/adrs/:id      -> 200 { adr, edges, diagnostics } | 404
```

- `:id` accepts `adr:0068` or `0068`; anything else is 400
  `{ "error": "invalid adr id" }`.
- Detail returns the record plus edges where the record is `from` or `to`.
  Bodies stay on `GET /api/repo/docs/file?path=...`; no second body surface.
- Same loopback and origin policy as the existing operator API. `Cache-Control:
  no-store` in v1.

## 8. Tests

`test/docs/adr-index.test.ts`:

- Fixtures: accepted ADR with every field; proposed ADR; ADR 0040-style wrapped
  `Depends on`; header/frontmatter conflict; frontmatter-only; missing status;
  duplicate number; dangling ADR link; self-reference; malformed filename.
- Assert precedence, continuation lines, relation extraction, reverse
  supersession, diagnostics, and deterministic ordering.
- `readAdrIndex` in a temp repo: confinement (path escape rejected), cache
  invalidation after rewrite, and no writes (hash `.trellis/ops.json` before and
  after; snapshot directory metadata).

`test/ui/repo-docs-adr.test.ts`:

- 200 list shape, 200 detail, 404 unknown, 400 malformed id.

`--check` coverage:

- Run `node scripts/docs-index.mjs --check` on a clean tree (pass) and after
  mutating an ADR status (fail), using `--root`.

## 9. Gated slice 4: EAV registration

Do not implement in v1. ADR 0068 allows derived entities and edges, but the
kernel has no derived-fact namespace today: `Fact` has no `derived` flag,
`refreshMaterializedStore` replaces the store wholesale, and
`integration-snapshot.json` persists the materialized result. Registering ADR
facts without ops would need:

1. A read-only derived namespace in `EAVStore` (or a sibling store) that
   survives `refreshMaterializedStore` without entering snapshots.
2. Exclusion from sync and from `listKernelOps`.
3. A refresh trigger tied to the same stat cache.

Gate on a real EQL-S consumer. Do not fake derived facts with ops.

## 10. Acceptance mapping

| KRN-519 criterion | Where |
| --- | --- |
| Spec file exists | this document |
| `npx vitest run test/docs/adr-index.test.ts` | §8 |
| `node scripts/docs-index.mjs --check` | §7.2 (includes the `llms.txt` marker prerequisite) |
| INDEX ADR rows use header status | §4, §7.2 |
| Parsing writes zero ops | §6, §8 |
