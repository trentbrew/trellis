---
name: vcs
description: Work in a Trellis-tracked repository using issues, agent lanes, milestones, decisions and presence. Use when .trellis/config.json exists, before starting or closing work, when changing branches or worktrees, or when a task needs a durable decision or checkpoint. Also for the Idea Garden (abandoned work) and semantic diffs.
---

# VCS work in a Trellis repository

This is an **interactive lifecycle protocol**, not `trellis workflow run`. Use the Trellis CLI for state changes; if the harness exposes `trellis_*` MCP tools, prefer them. Never edit `.trellis/ops.json`, `kernel.db`, or other kernel files directly.

## Detect the repository and its prefix

- A Trellis repo has `.trellis/config.json`.
- Read its `issuePrefix`. If it is missing, stop and ask before creating issues. Do **not** silently mint `TRL`.
- `TRL` is reserved for the system repo (`turtlehq/turtleos`). Never use another repo's prefix.
- Existing `TRL-*` ids in other repos are legacy aliases. Do not rewrite them.

## At session start

1. Prefer `turtle-status` when it exists; otherwise run `trellis status` and `trellis whereami`.
2. Run `trellis issue list` and look at `queue` / `in_progress` before inventing work.
3. Run `trellis who` to see peers, lanes and claims.
4. Presence: if the host maintains a heartbeat, it is automatic. Otherwise run `trellis presence announce --client <client>` with a **stable** `TRELLIS_SESSION_ID` (the harness session id or a deterministic kind:pid key), never a fresh random id per call.

Before building something new, check the Idea Garden for abandoned work that already covers it: `trellis garden search -k "<keyword>"`, then `trellis garden revive <id>` if one fits.

## Claim and isolate

- `trellis issue start <ID>` creates and enters an agent lane (and usually a branch). Use `--no-lane` / `--no-branch` only when the repo's policy explicitly says so.
- If the command prints `export TRELLIS_LANE_ID=…`, keep that environment variable for the session. Keep `TRELLIS_SESSION_ID` stable.
- Run `trellis lane status`. Work in the lane worktree it reports, not the main tree.
- One agent owns one lane. Never edit another agent's worktree or promote their lane.
- If the lane has picked up work from another domain, start a fresh one with `trellis lane split --name <domain>` before promoting.
- If blocked, use `trellis issue block <ID> <blocker>` or `trellis issue pause <ID> -n "why and what must happen first"`; do not silently drop the work.

## Do the work

- Inspect the issue first: `trellis issue show <ID>`. If `docs/issues/<ID>/` exists, read it.
- If the host provides `turtle-commit`, use it for writes:
  `turtle-commit --reason "..." [paths]`
  It commits and records a decision. If there is no host wrapper, follow the repo's documented commit policy. Do not use plain `git commit` when a wrapper is provided.
- Record decisions through the host's commit/decision wrapper (`turtle-commit` on TurtleOS, `turtle-record-decision` elsewhere). `trellis decision` is the read/inspect surface (`list`, `show`, `chain`).
- Checkpoint validated chunks with `trellis milestone create -m "..."` and/or `trellis checkpoint`.
- Presence is ephemeral. Let the host heartbeat keep it fresh; if there is none, refresh with the same stable session id. Do not mint a new session per call.

## Test suites, diffs and handoffs

- If the repo has `.trellis/tests.json`: `trellis test --list`, `trellis test <suite>`, and criteria can name a suite (`trellis issue ac <ID> "<case>" --suite <suite>`).
- `trellis sdiff <fileA> <fileB>` compares symbols (added, removed, renamed) rather than lines.
- To record a handoff as a child issue: `trellis protocol send --parent <ID> --from <role> --to <role> --re <ID> --status HANDOFF --body "..."`. Re-orient with `trellis whereami`.
- VCS lanes isolate file and op journals. The graph MCP `agent:<id>` lanes only attribute graph writes.

## Verify and finish

- Before checking, review the edge cases the change touches: empty or missing input, a second session or pane, existing user state it could overwrite, other repos or scopes, a fresh machine.
  - **In scope and testable:** add it as a criterion with a real test, `trellis issue ac <ID> "<case>" --test "<command>"`, and make it pass.
  - **Out of scope or not testable now:** do not add it to this issue. An unverifiable criterion blocks the close and invites gaming the gate. List it in your close report as a follow-up, and create it with `trellis issue create -t "<case>" --parent <ID>` only when the user asks.
- Run `trellis issue check <ID>` to execute its acceptance criteria. Fix failures.
- Mark criteria passed with `trellis issue ac-pass <ID> <n>` only after verifying them. Never game the criteria gate.
- Review the lane with `trellis lane diff <LANE_ID>`. When the work is ready, `trellis lane promote <LANE_ID>` (if using lanes). Preview conflicts first with `--dry-run --explain`; `--require-test` gates on the repo's required suites.
- Close with `trellis issue close <ID> --confirm` when criteria pass. A confirmed close may auto-promote the bound lane; `--no-promote` refuses to close instead while ops are unpromoted.
- `trellis lane gc` lists stale lanes (dry run). Run it with `--apply` only when asked.
- Run `trellis presence clear` when the session ends if presence is not managed by a harness heartbeat.
- Finish with `turtle-status` or `trellis status`; confirm there is no stale lane or presence.
- When you write a handoff, give every open item its issue id or mark it `no issue yet`, so a known gap never exists only as prose.

## Prefix rules

- A repo's configured prefix is local to that repo. `TRL` is only for the system repo.
- If `turtle-vcs-prefixes` is available, run `turtle-vcs-prefixes check` before creating issues in a new repo.
- Do not change a prefix unless explicitly asked. If asked, use `turtle-vcs-prefixes set <repo> <PREFIX>`; it checks collisions and preserves existing issue ids.
- A prefix change affects new issues only. Old ids remain valid aliases.

## Safety rules

- Never edit the op log, kernel database, or issue history by hand.
- Never close an issue, force-promote a lane, or delete a decision/milestone without explicit instruction.
- Never commit unrelated changes, rewrite history, or push unless asked.
- Never share a lane/worktree with another agent.
- If the lane or presence environment is missing, say so. Do not fabricate a claim.

## Quick reference

```bash
trellis status
trellis whereami
trellis issue list
trellis issue show <ID>
trellis issue start <ID>
trellis lane status
trellis lane diff <LANE_ID>
trellis lane promote <LANE_ID>
trellis issue check <ID>
trellis issue ac-pass <ID> <n>
trellis issue close <ID> --confirm
trellis milestone create -m "..."
trellis decision list
trellis presence announce --client <client>
trellis presence clear
trellis who
```
