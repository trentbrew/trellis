---
title: ADR 0069: Declared vocabularies; lexicons extend enum-shaped fields without engine patches
description: The allowed values of an enum-shaped field come from lexicons, Trellis's own built-ins included; undeclared values fail closed. First consumer is Device.kind.
created: 2026-12-20
updated: 2026-12-20
status: proposed
---

# ADR 0069: Declared vocabularies; lexicons extend enum-shaped fields without engine patches

**Status:** Proposed. Decision 1 and decision 2 for `Device.kind` are implemented.
**Date:** 2026-12-20
**Depends on:** [0061](./0061-lexicons.md) (lexicons), [0047](./0047-datalog-logic-layer.md) (rules as graph data)
**Related:** [0068](./0068-substrate-schema-boundary.md) (substrate test), [0048](./0048-types-relations-objects.md); turtleOS ADR 0013 (lexicon bundle shape), os-sandbox ADR-0046 §3 ("domain meaning ships as Lexicon, not kernel patches"), os-sandbox ADR-0021 (`Device.kind: vm`)
**Impacted components:** `src/lexicon/vocabulary.ts` (new), `src/identity/pairing.ts`, `src/cli/index.ts` (`pair`, new `lexicon`)

## Context

The kernel is meant to be nomic: when a domain needs something new, it should be expressible with the kernel's own primitives and amendable by data, not by a patch to engine code. Rules (0047), types and relations (0048), lexicons (0061) and views (0064) already move in that direction.

Enum-shaped fields are the remaining hole. `trellis pair provision --kind vm` fails with `Unknown device kind: vm (desktop, cli, cloud-sprite, sandbox)` because the kinds are hardcoded three times: the `DeviceKind` union in `src/identity/pairing.ts`, a list in the CLI, and the `--kind` help text. The turtleOS `vm@0.1` lexicon already says what it needs, `"extends": { "Device.kind": ["vm"] }`, and nothing reads it. The same shape recurs in `DeviceTransport`, `DeviceSyncState` and `CollectionFieldType` (0048 needed a kernel change just to add `schedule`).

The device registry is JSON under `~/.trellis/devices`, not graph entities, and Trellis has no lexicon store yet (0061 is proposed). So the declaration cannot live in the graph today.

## Decision

### 1. A vocabulary is the union of lexicon declarations

A lexicon bundle manifest (`lexicon.json`, the turtleOS ADR 0013 shape) may carry `extends`, a map from a `Type.field` target to the values it adds:

```json
{ "id": "vm", "version": "0.1.0", "extends": { "Device.kind": ["vm"] } }
```

A field's vocabulary is the union over every loaded lexicon. `vocabulary(target)` returns the values and, for each, the `id@version` of every lexicon that declares it.

### 2. Built-ins are a lexicon too; undeclared values fail closed

Trellis's own values are declared by a built-in `trellis` lexicon (`TRELLIS_LEXICON`) through the same resolver, so built-ins get no special path. A write with a value no lexicon declares is refused (`assertDeclared`), and the message names the declared values, where to declare a new one, and any bundle that failed to load.

For `Device.kind` the check runs in the library, not only the CLI: `provisionDevice`, `registerDevice`, `pairJoin`, and `pairApprove` (the approving host signs the kind, so it must declare it too). Reading an existing record never checks its kind.

### 3. Sources

1. The built-in `trellis` lexicon.
2. `<dir>/<bundle>/lexicon.json` for each `dir` in `~/.trellis/lexicons` and `TRELLIS_LEXICON_PATH`.

A bundle that doesn't parse, or whose `extends` is malformed, is reported and contributes nothing. It never widens a vocabulary. `trellis lexicon list` shows what loaded and what failed; `trellis lexicon values [Type.field]` shows each value and who declares it.

When 0061 lands, `trellis:Lexicon` entities become a third source for the same resolver, and the vocabulary becomes graph data that syncs and is versioned with the op log. Callers don't change.

## Consequences

- `pair provision --kind vm` works once a lexicon declares `vm`, with no engine change. An undeclared kind still fails.
- `DeviceKind` is `BuiltinDeviceKind | (string & {})`: built-ins keep autocomplete, and the type no longer pretends to be the authority.
- `Device.transport` and `Device.syncState` are declared in the built-in lexicon but not yet enforced on write. Enforcing them is a one-line call each.
- A lexicon installed on one host doesn't exist on another until it is installed there. A device whose kind the approving host doesn't declare cannot be approved. That is the intended fail-closed behavior, and it is a reason to prefer graph-backed lexicons (decision 3) once they exist.

## Not covered

- **Who may amend a vocabulary.** Any bundle on disk can declare a value. That is acceptable for `Device.kind` today because kind gates no authority: it is a label on a root-signed authorization, and nothing grants capabilities by kind (checked 2026-12-20). If any decision ever keys off kind, declaring a kind must become an owner-signed op. That amendment rule is the missing nomic "referee", and it needs its own ADR.
- **`CollectionFieldType`.** A field type has behavior (validation, coercion, UI), not just a name, so a declaration alone cannot add one. It needs a declared name plus a registered adapter, the pattern 0059 uses for formula dialects.

## Alternatives considered

- **Add `vm` to the union.** Rejected: the next kind repeats the patch, which is the failure this ADR exists to stop.
- **Accept any string.** Rejected: typos become permanent signed records, and nothing documents what a kind means.
- **Store the vocabulary in the hub graph now.** Deferred: the hub graph is turtleOS's, not Trellis's, and Trellis has no lexicon store until 0061. The resolver's source list is the seam.
