# Example: one interactive VCS change

This is a worked outline, not a script to run blindly. Substitute the real issue
id, lane and paths.

```bash
# 1. Orient
turtle-status
trellis issue list
trellis who

# 2. Claim and isolate
trellis issue start TRL-42
export TRELLIS_LANE_ID=...        # if `issue start` printed it
trellis lane status

# 3. Announce presence (refresh before long work)
trellis presence announce --client opencode

# 4. Work and record
trellis issue show TRL-42
# edit in the lane worktree
turtle-commit --reason "handle the empty case" path/to/file.ts
# use the host decision wrapper if `turtle-commit` is not available

# 5. Verify and finish
trellis issue check TRL-42
trellis issue ac-pass TRL-42 1      # only after verifying
trellis lane diff "$TRELLIS_LANE_ID"
trellis lane promote "$TRELLIS_LANE_ID"
trellis issue close TRL-42 --confirm
trellis presence clear
turtle-status
```

## What this example is not

- It is not `trellis workflow run vcs.change`. `vcs.change` is an interactive
  protocol; the agent decides when each step applies.
- The commit step is host-specific. On TurtleOS, `turtle-commit` is the write
  path; on another host, use that repo's documented commit wrapper.
