---
title: ADR 0072: Trellis owns the graph and the repo harness; the host owns the network
description: Trellis keeps the graph, repo work, signing and one sync command; the host tool (turtle) owns discovery, pairing, listening and transports; hosting, interfaces and packages become add-ons.
created: 2026-12-27
updated: 2026-12-27
status: proposed
---

# ADR 0072: Trellis owns the graph and the repo harness; the host owns the network

**Status:** Proposed, except the mirror rule in §3 (a pull lands in a read-only copy), accepted and built 2026-12-27
**Date:** 2026-12-27
**View:** [interactive version](../artifacts/adr-0072-command-surface.html)
**Depends on:** [0068](./0068-substrate-schema-boundary.md) (the substrate test), [0071](./0071-local-causality-and-merge-semantics.md) (merge semantics), [0020](./0020-qr-device-pairing.md) (device pairing)
**Related:** [0031](./0031-trellis-clone-and-project-registry.md), [0040](./0040-lane-boundary-oss-and-hosted-platform.md), [0052](./0052-agent-liveness-census.md), [0053](./0053-admin-operator-api.md)
**Amends:** [0060](./0060-iroh-peer-transport.md) decision 7 (`trellis wire` stops being its own verb)
**Supersedes:** nothing

## Context

Trellis has 94 top-level commands. The host tool, `turtle`, has more than a hundred. They grew side by side, and nothing says which one a new command belongs to.

- **Twelve names exist in both:** `agent`, `ask`, `note`, `ontology`, `peer`, `presence`, `publish`, `remote`, `sandbox`, `search`, `status`, `update`.
- **Some of them mean different things.** `trellis peer` is a person; `turtle peer` is a machine. `trellis remote` is a hosted ledger; `turtle remote` is a machine snapshot.
- **Pairing exists twice.** `trellis pair` authorizes a device under a person's identity. `turtle peer pair` compares a code between two machines and keeps an unrelated key.
- **Seven commands move changes between copies:** `sync`, `realtime-sync`, `wire`, `remote`, `pull`, `clone`, `federation`. They do not all apply the same checks. [0060](./0060-iroh-peer-transport.md) routes `wire` through `engine.integrateOps` (`src/engine.ts:951`), which checks each op's hash and signature. The `realtime-sync` daemon applies only a rate limit and a risk policy, then appends to the journal without either check (`src/cli/sync-cli.ts:66`).
- **Unsigned ops are accepted.** `integrateOps` verifies a signature when there is one; an op without one is applied and reported as `unattributed`.

The last point is the one that can lose data. Which checks an op passes should not depend on which command carried it.

## Decision

### 1. The test

Ask these in order. The first yes decides.

1. Does it need to know about this machine or another one: its network, processes, windows, devices? **Host.**
2. Would someone need it to work in a repo on a machine without `turtle`? **Trellis.**
3. Otherwise it is an **add-on**: installed separately, in neither core tool.

### 2. Trellis keeps the rules of sync; the host carries the bytes

| Trellis | Host |
| --- | --- |
| Hash, sign and verify ops | Find machines |
| Decide what is accepted, quarantined or rejected | Compare the code, hold the connection |
| Merge, and show conflicts ([0071](./0071-local-causality-and-merge-semantics.md)) | Listen on a port, run at login, trust a network |
| Keep a mirror of another copy | Notify the person |

Merge safety is a property of the graph, so it cannot depend on the host tool being installed.

### 3. One `sync` command, one set of gates

`trellis sync` replaces `realtime-sync`, `wire`, `remote`, `pull` and `federation`; `clone` stays, for a first copy. Every path ends in `engine.integrateOps`, after the daemon's rate limit and risk policy; the raw append is removed.

- `sync pull <address>`, `sync push <address>`, `sync serve`, `sync status`, `sync quarantine`, `sync remote` for saved addresses.
- An address is a path, an `https:` URL or an Iroh ticket, so Trellis syncs on its own.
- `sync serve --stdio` and `sync pull --stdio` speak the same protocol over standard input and output. The host tool connects them to a paired machine. This uses the existing `SyncTransport` interface, so the host needs no second engine.
- A pull from another person or machine lands in a read-only mirror ([0060](./0060-iroh-peer-transport.md) decision 5). Merging it is a separate command.
  - *Accepted 2026-12-27.* `trellis wire pull` does this now: one copy per endpoint in `.trellis/mirrors/`, listed with `trellis wire copies`. Each store counts its own issue numbers and the number is the entity id, so applying a pull directly merged two unrelated issues into one without an error. Merging needs permanent issue ids first.
  - *Built 2026-12-27:* `trellis wire serve` answers only this identity and the devices approved under it with `trellis pair` (§4). The caller signs both endpoint ids with its device key; the key is looked up on every message, so revoking a device cuts it off at once. A machine knows only the approvals made on it or for it, so two devices approved elsewhere cannot yet read from each other.
- Unsigned ops from another machine stay in the mirror, marked unattributed. Merging them takes an explicit flag.

### 4. Trellis owns who is trusted; the host owns the ceremony

Authorizing a device is a signed fact under a person's identity, so it stays in Trellis as `trellis identity device add | list | revoke`. Discovery and comparing the code are host work. `turtle peer pair` ends by writing that fact, and its own key becomes a connection key only.

Being paired and being the same person are separate. A paired machine may send messages. Only an authorized device may sync a graph by default.

### 5. A name means one thing

`peer` means a machine, and belongs to the host. A person is `trellis person`. A name used by both tools must mean the same thing in both, with the host's version calling Trellis.

### 6. Every command, assigned

Keep 60, fold 12, move 2 to the host, make 20 add-ons. What moves to the host is mostly functions inside the sync commands, not whole commands.

| Outcome | Group | Commands |
| --- | --- | --- |
| Keep | Graph | `entity`, `fact`, `link`, `rule`, `ontology`, `lexicon`, `query`, `repl`, `search`, `reindex`, `refs`, `parse`, `sdiff`, `db`, `storage` |
| Keep | Work | `init`, `status`, `log`, `files`, `diff`, `branch`, `merge`, `milestone`, `checkpoint`, `issue`, `decision`, `adr`, `note`, `plan`, `wip`, `whereami`, `cadence`, `report`, `telos`, `cycle`, `mirror`, `garden`, `git`, `import`, `export`, `watch`, `test`, `ops`, `doctor`, `examples` |
| Keep | Harness, in a repo | `lane`, `guard`, `who`, `presence`, `protocol`, `context`, `mcp`, `agent`, `workflow`, `pipeline`, `profile`, `seed` |
| Keep | Trust and sync | `identity`, `sync`, `clone` |
| Fold | into sync pull | `pull` |
| Fold | into sync serve, sync pull | `wire` |
| Fold | into sync remote (provisioning becomes an add-on) | `remote` |
| Fold | into sync --watch, sync quarantine | `realtime-sync` |
| Fold | into sync remote; already marked legacy | `federation` |
| Fold | into identity device | `pair` |
| Fold | into person | `peer` |
| Fold | into clone, publish by identity | `project` |
| Fold | into search | `ask` |
| Fold | into import git-bug | `import-git-bug` |
| Fold | into import github | `import-github` |
| Fold | into ops repair | `repair` |
| Move to the host | turtle agent | `code` |
| Move to the host | turtle agent list | `agents` |
| Add-on | Hosting | `deploy`, `vm`, `ledger-sprite` |
| Add-on | Interfaces | `studio`, `ui`, `admin`, `admin-dev`, `cms` |
| Add-on | Packages | `registry`, `add`, `list`, `remove`, `update`, `publish`, `skills` |
| Add-on | Browser | `browser`, `sandbox` |
| Add-on | Development | `eval`, `query-stress`, `season` |

`db deploy` and `remote provision` go with the hosting add-on, and `mcp gateway` goes with them. The rest of `db` and `mcp` stays.

### 7. Order of work

1. Accept this ADR. New commands follow the test.
2. Remove the raw append, so every sync path uses the gates.
3. Add `identity device` and `--stdio`; point `turtle peer pair` at them.
4. Fold the sync commands. An old name keeps working and prints its replacement until the next major version.
5. Move the add-ons out, each after a search for what calls it.

## Consequences

**Good**

- One place decides what enters a graph.
- The host can change transports without touching merge code.
- `trellis --help` drops from 94 commands to about 62.

**Costs**

- The sync protocol over stdio becomes a public contract between two tools and needs a version number.
- Most commands are registered in `src/cli/index.ts` (8,770 lines). Folding them means splitting that file first.
- Scripts and agent instructions that use old names need the transition period. A search of sibling repos found callers of `sync`, `vm`, `sandbox` and `code`, and none for the other sync commands. It cannot see use outside those repos.

## Open questions

1. **Machine-wide agent list.** `trellis agents` covers a directory tree ([0052](./0052-agent-liveness-census.md)). Recommended: move it to the host and keep `trellis who` for one repo.
2. **Admin.** Its HTTP API serves other clients ([0053](./0053-admin-operator-api.md)). Recommended: keep the API in the library, and make the command and interface an add-on.
3. **Machines that are paired but not yours.** Recommended: messages only, and no graph sync unless a person grants it.
4. **How long old names last.** Recommended: until the next major version.
5. **Unsigned changes from another machine.** Recommended: keep them in the mirror and require a flag to merge, because old journals contain unsigned ops.

## Alternatives considered

- **Leave both as they are.** Rejected: two pairing systems and mixed checks already exist, and hub sync between machines is about to be built on one of them.
- **Move all of sync to the host.** Rejected: Trellis could not sync without it, and merge rules would live outside the graph they protect.
- **Merge the two tools.** Rejected: Trellis runs in places with no desktop, including browsers and servers.
