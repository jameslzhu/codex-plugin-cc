---
name: delegating-to-codex
description: Use when a Coordinator hands one bounded implementation or review to Codex through `codex-lane`, so Codex spends the tokens and Claude keeps planning and acceptance.
---

# Delegating to Codex

Use `subpowers:using-subpowers` for the `ASSIGNMENT` and `HANDOFF` fields.
Codex loads `subpowers:worker` itself. Send your constraints as written;
do not paraphrase or soften them.

## Implementation

1. Write an `ASSIGNMENT` (Role: worker) to a file outside the worktree:
   objective, owned files, exclusions, interfaces to keep, and the commands
   that define done. Write stubs or types first when an interface matters.
   Done commands must run offline with dependencies installed. Tell Codex to
   leave changes uncommitted and to keep the `HANDOFF` under 20 lines.
2. Create the lane's worktree (`subpowers:worktree-layout`) and install
   dependencies there.
3. Run `codex-lane task --write --cwd <worktree> --prompt-file <file>` in
   Bash with `run_in_background` and `timeout: 7200000` (the default stops
   it at 30 minutes). Bash notifies you on exit; do not poll. Never pass
   `--background`. A run lasts at most two hours and dies with your session.
4. Read only the printed projection: status, final message, changes. Open the
   `result:` JSON only when the projection is missing or looks wrong.
5. Re-run the done commands yourself, plus any network checks. Codex has no
   network and cannot commit, so a Codex failure naming the network or a
   read-only path is a sandbox artifact until you reproduce it. Read full
   diffs only for interface files, files outside the owned list, or failures.
6. Commit the accepted changes in the worktree with an
   `Assisted-by: Codex/<model>` trailer plus your own attribution, and
   merge. Otherwise take the work over, or send one follow-up: rerun the same
   command (`--write --cwd`) with `--resume-last` and a new prompt file.
   Follow up only after a run that finished in this session. After a
   timeout, TaskStop or lost session the job stays "running" and
   `--resume-last` fails, so start a fresh task.

Treat the run as `needs-review` when the final message is not a `HANDOFF`,
when the wrapper exits non-zero, or when a failure matches step 5.

## Review

A review is a read-only `codex-lane task` (no `--write`) with `--cwd` set to
the checkout under review. Write its `ASSIGNMENT` from `subpowers:reviewer`,
or `subpowers:security-reviewer` for a security or adversarial review; the
plugin adds no review prompt of its own.

## Defaults

`task` runs `gpt-6.2-sol` at medium effort; `--model` and `--effort`
override. The wrapper refuses `--write` outside a linked worktree. Use one
lane per worktree.
