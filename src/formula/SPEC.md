# formula-core; semantics (ADR 0072, amends 0059)

Normative semantics follow the Blood formula reference SPEC
(`turtlehq/formula` v0.1.0 `lib/SPEC.md`). The TS implementation in this
directory is the production runtime; the Blood implementation is the oracle
and reference. The conformance corpus is `test/formula/blood-corpus.jsonl`
(extracted from the Blood test suite) plus `test/formula/matrix.jsonl`.

## Dialects

| Tag | Surface | Entry |
| --- | ------- | ----- |
| `kernel-fn` | `$mul($a, $b)`, `$customer.tier`, `fn($x) => $x.amount` | `parse(expr, 'kernel-fn')` |
| `cms-brace` | `{field} * 2` | nested `{name}` is a single top-level record key |
| `pb-compat` | `@field * 2`, `@request.auth.id`, `@a.b`, bare calls | integers/strings/`!`/`&&`/`||`/comparisons; rejects `$` refs with `PbKernelRefForbidden` |

Parse errors throw `ParseError` with a machine-readable `kind` and UTF-8 byte
`span` (`{ start, end }`). Runtime failures are values (`FormulaErr`).

## Context and paths

```ts
interface EvalContextV1 {
  record: Record<string, unknown>;
  request?: Record<string, unknown>;
  links?: Record<string, unknown>; // keys are string ids, read by $get
}
```

- Paths resolve on `record` unless the field carries `scope: 'request'`
  (`@request.*` in pb-compat).
- Missing values resolve to `null`; field lookup never unwraps a list.
- Nested object/list access walks keys; missing mid-path yields `null`.
- `$get(id, path)`: id may be a string, number (formatted by JS number rules),
  boolean, object with `@id`, or one-element list. A plain object id reads the
  path inline without recording link deps; a link id records
  `link:<id>.<path>` per hop and returns the hydrated record/value. Numeric
  `42` reads key `"42"`.

## Value semantics

- **Truthiness:** null/undefined, false, 0, NaN, empty string, and `Err` are
  falsy; non-empty lists are truthy, and a one-element list takes its element's
  truthiness.
- **Numeric coercion (`toNumber`):** null/undefined → 0, booleans → 0/1, loose
  numeric strings trimmed (empty → 0, decimal/exponent/`Infinity` only, no hex),
  single-element lists unwrap recursively, other values → NaN.
- **String coercion (`valueToString`):** null/undefined → `""`, booleans
  `"true"`/`"false"`, numbers via JS `String()` (`-0` → `"0"`, `1e21` →
  `"1e+21"`, NaN/Infinity named), one-element lists unwrap, other lists →
  `"[list]"`, objects → `"[object]"`, `Err` → `"Err(<errorText>)"`.
- **Equality (`strictEq`):** unwrap single-element lists, then same primitive
  kind only; `NaN != NaN`; lists/objects are never equal.
- **Relational comparison:** both unwrapped operands strings → UTF-8 bytewise
  lexicographic; otherwise numeric comparison; NaN makes ordered comparisons
  false.
- **Arithmetic:** `+ - * /` coerce with `toNumber`; errors propagate.
- **`&&` / `||` / `!`:** booleans with short-circuiting; errors propagate from
  the evaluated side. `$if` evaluates only the taken branch.

## Errors and budgets

- `FormulaErr` values carry `kind`, optional `name`, and `span`:
  `UnknownFunction("$name")` (call span), `LambdaNotCallable`, and any host
  failures. Eager call arguments evaluate left-to-right, returning the first
  `Err` without calling the builtin; `$if` short-circuits.
- `ParseError` / `FormulaError` (budget) are thrown. Defaults:
  `{ max_depth: 64, fuel: 10_000 }`. Parse spends fuel/depth per parse step;
  evaluation spends one fuel per visited node and builtin cost after arguments
  evaluate. `evaluateReport` reports `value`, `deps`, `fuelUsed`, `maxDepth`.

## Builtins and registry

Frozen v1: `$add`, `$sub`, `$mul`, `$div`, `$if`, `$gt`, `$eq`, `$round`,
`$concat` (cost 1). `$round(v, d=0)` rounds half toward +infinity at
`10^d`; `$concat(...)` joins `valueToString` results.

Opt-in list helpers (`registerLists`): `$sum`, `$count`, `$avg`, `$min`,
`$max`, `$at`, `$in`, `$pluck`, `$join`, `$map`, `$filter`, `$any`, `$all`.
The last four accept a `fn($x) => expr` lambda or a field-string form. `$map`
over a list returns a list; `$filter` returns the kept elements; `$any`/`$all`
return booleans and stop on their first decisive item. Lambda locals shadow
record fields only for the first path segment and are not recorded as deps.

`Registry` is a versioned host overlay: registering a v1 name or an existing
host name returns `false` and never shadows.

## Tracking, inspection, serialization

- `evaluateTracked` returns `{ value, deps }`; `Deps` supports `len`, `has`,
  `keys()`. Keys are `record.<path>`, `request.<path>`, or
  `link:<id>.<path>` (empty path → `link:<id>`). Untaken lazy branches and
  lambda-local fields contribute no keys.
- `inspect(ast)` walks the AST statically: deduplicated `{ scope, path, key }`
  fields (excluding any first segment matching a lambda param) and deduplicated
  calls.
- `serialize(ast, dialect)` is canonical and round-trippable for corpus rows.
  Numbers use JS formatting; strings are double-quoted; binary/boolean
  expressions are parenthesized; calls strip the leading `$` only in
  `pb-compat`.

## Consumers and adapters

`adapters/` keeps `evaluateKernel`, `evaluateCms`, `evaluatePb`,
`assertPbSurface`, and `classifyPbCompat` (three labels `cms-numeric` |
`shablon-rich` | `invalid`). Production query-engine work (ADR 0072 slices 3–6)
adds `computed`/`rollup` plan operators over this core; it does not add a
second evaluator.
