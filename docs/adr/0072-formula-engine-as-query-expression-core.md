---
title: ADR 0072: Formula engine as the query expression core
description: The Blood-specified formula core becomes the one value/expression authority; the query engine keeps semi-naive Datalog and adds computed and rollup plan operators over the formula engine.
created: 2026-12-29
updated: 2026-12-29
status: proposed
---

# ADR 0072: Formula engine as the query expression core

**Status:** Proposed
**Date:** 2026-12-29
**Issues:** none filed yet; slice 1 is implemented in `src/formula` with the Blood conformance corpus (`test/formula/blood-corpus.jsonl`)
**Amends:** [0059](./0059-frozen-formula-core-dialect-adapters.md) (formula core semantics and conformance contract), [0047](./0047-datalog-logic-layer.md) (expression evaluation inside the logic layer)
**Related:** [0009](./0009-kernel-formula-syntax.md) (kernel vs CMS syntax), [0010](./0010-kernel-rollups-and-relations.md) (rollups), [0045](./0045-user-defined-collections.md) (collection formula fields)
**Supersedes:** nothing
**Superseded by:**
**Impacted components:** `src/formula/*` (TS kernel implementation, source of truth for production) · `test/formula/*` (conformance corpus) · `src/core/computation/*` (expression/rollup consumers) · `src/core/query/*` and `src/core/kernel/logic-middleware.ts` (later slices) · external Blood reference (`turtlehq/formula` v0.1.0) as oracle/lab only

## Context

ADR 0059 froze a small v1 expression primitive: `cms-brace`, `kernel-fn`, and
`pb-compat` adapters over a parse/evaluate/serialize core with numeric coercion,
a nine-function registry, and a classification matrix. It deliberately deferred
graph edges, rollups, boolean filters, and richer values.

Since then the formula surface has moved:

- The Blood reference (`turtlehq/formula` v0.1.0) specifies the formula
  language the product actually needs: runtime `Err` values, lazy `$if` and
  short-circuit `&&`/`||`, nested record/request paths, qualified dependency
  tracking (`record.*`, `request.*`, `link:<id>.*`), `$get` link hops, lambdas
  over lists, opt-in list helpers, parse/evaluate fuel and depth budgets, static
  `inspect`, and exact JS number formatting. Its SPEC and test suite are the
  semantic oracle.
- The Trellis query engine (`src/core/query`) and logic middleware still carry
  separate expression paths (`ExprEvaluator`, ad-hoc formula helpers) and
  compute `formula`/`rollup` fields outside a single plan. That is a second
  evaluator and a second set of coercions.
- Collection formulas, saved computations, and future Datalog filters need one
  value model and one dependency-tracking mechanism. Query optimization and
  caching need to know which fields a plan reads, including through `$get`.
- 0059 left the definition of the frozen core as the authority. That role now
  belongs to the Blood SPEC. The TS kernel remains the production runtime; the
  Blood implementation is reference/oracle/lab/standalone/future runtime only,
  behind an explicit gate.

## Decision

### 1. One expression and value authority

The formula engine specified by the Blood reference SPEC is the single
value/expression core for Trellis. Its TS implementation lives in
`src/formula` and is what production imports. Dialects (`kernel-fn`,
`cms-brace`, `pb-compat`) remain thin adapters over that core; no surface,
query operator, or middleware gets its own expression evaluator or coercion
rules.

The core owns:

- **Values:** null, bool, number (JS number formatting), string, list, object,
  and `FormulaErr`. Runtime failures are values that propagate through
  operators and eager calls; parse failures and budget exhaustion throw
  (`ParseError` / `FormulaError`). Unknown functions carry the call span and
  name. A bare lambda evaluates to `LambdaNotCallable`.
- **Evaluation order:** lazy `$if`, short-circuit `&&`/`||`, left-to-right eager
  arguments with the first `Err` returned without calling the builtin,
  left-associative binary operators (Blood profile).
- **Paths and context:** nested paths on `record` / `request`, explicit
  `request` scope for `@request.*`, `$get(id, path)` for hydrated links
  (numeric ids stringify via JS number formatting, inline objects do not record
  link deps), and `links` in `EvalContextV1`.
- **Coercions at boundaries only:** field lookup returns the value as-is (a
  one-element list stays a list; it unwraps in numeric, string, truthiness,
  equality, and relational coercion helpers). String comparison is bytewise
  lexicographic. `$concat` uses `valueToString`; `$round` is half toward
  +infinity.
- **Tracking:** `evaluateTracked` returns the value plus deduplicated qualified
  dependency keys. Untaken lazy branches and lambda-local fields add no deps.
  `inspect` walks the AST statically and excludes lambda-locals.
- **Lambdas and lists:** `fn($x) => expr`, the opt-in list overlay (`$sum`,
  `$count`, `$avg`, `$min`, `$max`, `$at`, `$in`, `$pluck`, `$join`, `$map`,
  `$filter`, `$any`, `$all`), and field-string forms. Host registries add
  builtins and can never shadow a v1 name.
- **Budgets:** default parse/evaluate limits `{ max_depth: 64, fuel: 10_000 }`;
  parse spends depth/fuel per parse step, evaluation spends fuel per node and
  builtin cost after argument evaluation. Budget failures throw; formula errors
  stay values.

### 2. Query engine shape

The query engine keeps its semi-naive Datalog evaluator (0047). It does not
grow a second expression language or become a formula interpreter. Instead the
plan gains two operators over the formula core:

- **`computed`** — evaluates a formula field / projection expression against a
  row environment (`record`, `request`, `links`) and carries dependencies for
  caching and invalidation.
- **`rollup`** — evaluates aggregation expressions over related records using
  the same numeric/list/coercion rules as formulas.

`FILTER`, projections, and aggregate expressions route through the formula
parser and evaluator. Datalog rules stay rules; formulas supply scalar values,
predicates, and aggregates inside them. Query planning may fold or push down
formula operations, but evaluation semantics are those of the formula core.

### 3. Profile and compatibility consequences

Adopting the Blood profile changes the frozen 0059 surface in three places:

- `pb-compat` now accepts strings, bare function calls (`concat`, `round`, ...),
  comparisons, `!`, `&&`, and `||`, per Blood SPEC §3.3. Kernel `$` references
  stay fenced (`PbKernelRefForbidden`). Existing matrix rows that asserted
  parse errors for bare calls/strings (`p-rich-concat`, `p-rich-string`) and
  the skipped boolean `p-request` row are reconciled to their evaluated values.
- `&&` / `||` return booleans, not one of their operands; `$if` is lazy.
- Binary operators are left-associative (`10 - 3 - 2` is `5`), and the profile
  AST has explicit `cmp`, `and`, `or`, `not`, `lambda`, and call spans.

Existing consumers keep their entrypoints (`parse`, `evaluate`, `serialize`,
`parseAndEvaluate`, adapters). Runtime `FormulaErr` values are mapped to `null`
where a consumer expects a stored scalar (collection computed fields).

### 4. Conformance corpus

The contract is a tracked JSON conformance corpus extracted from
`turtlehq/formula` v0.1.0 `lib/formula_tests.blood` plus the existing matrix:
`test/formula/blood-corpus.jsonl` covers parse errors and spans, coercions and
JS number formatting, lazy control flow and errors-as-values, pb profile and
classification, tracking, link hops, lambdas/list extensions, registries,
budgets, reports, inspection, and serialization round-trips. `matrix.jsonl`
continues to cover the dialect corpus and consumers. Adding a semantic feature
to the TS core requires a Blood reference test or corpus row first.

### 5. Blood is reference, not production

The Blood implementation is the semantic oracle and lab for future language
work. It is not imported by the TS kernel and is only used as a standalone or
future runtime behind an explicit gate. Where the TS kernel and Blood disagree,
the SPEC/corpus issue is resolved in the reference first, then mirrored here.

## Alternatives considered

| Option | Why not |
| --- | --- |
| Rewrite the query engine in Blood and use it as the production engine | Blood is a standalone/reference runtime; the kernel, middleware, CLI, and tests are TS. A full rewrite couples the query-engine change to a language/runtime migration and would replace a working semi-naive engine. |
| Keep the separate `ExprEvaluator` and add formula features to it | Produces two value models, two dependency trackers, and drift between CMS/kernel/query behavior. This is the failure 0059 was meant to stop. |
| Make the query engine interpret formulas directly | Datalog's ordering, recursion, and stratification are distinct from expression evaluation. A computed/rollup operator over one formula core preserves both. |
| Adopt a third-party expression library | Adds a dependency and unpinnable coercion/tracking/round-trip semantics; the Blood SPEC already owns the surface. |
| Freeze the old 0059 v1 semantics and add a new dialect | Leaves existing strings/calls/booleans rejected in pb and keeps the old error model; the Blood profile is the intended evolution of the same core. |

## Consequences

### Positive

- One coercion, value, error, and dependency model for formulas, computed
  fields, rollups, and query filters.
- Query planning can cache/invalidate on qualified dependency keys, including
  link hops, because tracking is part of the core.
- Lazy branches and lambda locals stop creating false dependencies.
- The conformance corpus makes Blood/TS drift visible and keeps the Blood
  oracle available for future language slices.

### Negative / tradeoffs

- `pb-compat` accepts more expressions than before; consumers that relied on
  parse rejection must move that check to classification or a policy layer.
- `p-request` and `p-rich-*` matrix expectations change; any downstream caller
  asserting the old evaluator results must update.
- Budgets and error-as-value propagation are now observable behavior; callers
  that assumed exceptions for unknown functions must check `isFormulaErr`.
- Slice work spans the query engine later; until those slices land, the old
  query expression path and formula core coexist during migration.

## Follow-ups

- [x] Slice 0: ADR 0072 amending 0059/0047; update ADR index.
- [x] Slice 1: TS formula core in `src/formula` with Blood SPEC semantics,
  conformance corpus, tracked evaluation, `inspect`, registries, budgets, and
  adapters updated.
- [ ] Slice 2: tighten `src/formula/SPEC.md` and keep `blood-corpus.jsonl`
  regenerated/audited against the Blood reference tests.
- [x] Slice 3: `computed` plan operator and projection/filter routing through
  the formula core; consume `evaluateTracked` dependencies.
- [x] Slice 4: `rollup` plan operator and collection computed-field migration
  (replace remaining `ExprEvaluator` call sites, including `logic-middleware`).
- [x] Slice 5: Datalog rule bodies/predicates and aggregate expressions over
  the formula core; keep semi-naive evaluation and stratification unchanged.
- [x] Slice 6: cache/invalidation keyed by dependency keys; SQLite/substrate
  projection if needed; remove superseded expression helpers.
- [ ] Verify downstream surfaces (shablon PB fence, CMS client formula path,
  turtlenote computed fields) against the updated corpus and classifiers.
