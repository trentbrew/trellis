# vcs@0.1

The VCS lexicon bundle for Trellis. It contains the agent-facing VCS skill and
the harness-agnostic metadata for the Trellis MCP server. It does not contain
per-harness bindings, a command manifest, or a workflow engine.

## What is here

```
lexicon.json              identity, types, capabilities, skill path, MCP entry
skills/vcs/SKILL.md       interactive issue/lane/milestone/decision protocol
examples/issue-change.md  worked example of the protocol
```

## What is not here

- **No `bindings/*.json`.** `turtle-settings` is the sole projector for Claude
  Code, Codex, Antigravity, OpenCode, Cursor, Pi and Amp.
- **No command list.** Trellis's Commander CLI and MCP server are the
  definitions; a third list would drift.
- **No `core:Workflow` for `vcs.change`.** The interactive lifecycle is the
  skill. `core:Workflow` is for unattended/CI/subagent pipelines.
- **No hashes yet.** No consumer computes or checks them in P0.

## P0 install

1. Link the skill where `turtle-settings` already scans for shared skills:

   ```bash
   mkdir -p ~/.agents/skills
   ln -sfn "$HOME/repos/trentbrew/trellis/vcs@0.1/skills/vcs" ~/.agents/skills/vcs
   ```

2. Register the standard `trellis-vcs` MCP server in
   `~/repos/turtlehq/turtleos/config/agents/mcp.json`.

3. Enable `sync_skills` and `sync_mcp` in
   `~/repos/turtlehq/turtleos/config/agents/settings.json`, then:

   ```bash
   ~/repos/turtlehq/turtleos/bin/turtle-settings agents sync
   ```

The bundle stays in this repo. TurtleOS consumes it by reference; it does not
copy `SKILL.md` into `config/agents/skills/`.
