# Codex lane for Claude Code

A fork of [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)
(base `db52e28f4d9ded852ab3942cea316258ae4ef346`, plugin 1.0.6, Apache-2.0)
that lets a Claude Code Coordinator hand one bounded task to Codex and read
back a short result. Public fork: `jameslzhu/codex-plugin-cc`.

The upstream runtime (`scripts/`, `schemas/`, `prompts/`) is unchanged. Only
the Claude-facing wrapper is replaced. The plugin keeps the name `codex`.

## Intent

The author runs two plans: Claude Pro and a cheap Codex plan. Claude usage is
the scarce one. The aim is to move token-heavy work (reading code, editing,
running tests, retrying) onto Codex, and spend Claude where it adds most:
translating intent, planning, setting boundaries, and accepting or rejecting
results.

The split follows evidence. Subpowers 0.4 is a Claude rewrite of Codex-written
skills that Codex could not tighten itself; the role skills shrank 45-60% by
stating each rule once and pointing to the shared contract. So Claude owns
anything other agents or people depend on reading: skills, contracts,
interfaces, plans, reports. Codex implements behind those.

Supervision also costs Claude tokens, so the design bounds what Codex sends
back, not only what it may touch.

## Goals

- One command hands one bounded implementation task to Codex and returns a
  short `HANDOFF`, the touched files and the check results.
- Codex works in a worktree the Coordinator created, never in the
  Coordinator's checkout.
- Codex runs under the Subpowers worker contract, loaded natively, not pasted
  into each prompt.
- Codex can also review, through the same lane: a read-only `codex-lane task`
  whose `ASSIGNMENT` Claude writes from `subpowers:reviewer`.
- Taking a new upstream version is a `git merge upstream/main` that conflicts
  only in wrapper files.

## Non-goals

- Changing the upstream runtime.
- Codex as Coordinator or Director, or Codex writing skills, contracts or
  user-facing reports.
- The upstream stop-time review gate.
- Prompts or review logic in the plugin. The wrapper passes Claude's
  `ASSIGNMENT` to Codex unchanged; prompting lives in Subpowers.

## Anti-goals

These are failures even if everything else works.

- Claude reads Codex's full transcript or progress stream in normal use.
- Constraints are rewritten or softened between Claude and Codex.
- Codex edits outside its worktree, or the Coordinator's checkout changes
  without the Coordinator merging it.
- The fork drifts so far from upstream that updates need manual merging.

## Constraints that shaped the design

- The runtime's `task` takes `--cwd`, `--prompt-file`, `--write`
  (workspace-write sandbox, otherwise read-only), `--json`, `--background`,
  `--model`, `--effort`, `--resume-last`. Its JSON result is
  `{status, threadId, rawOutput, touchedFiles, reasoningSummary}`; `rawOutput`
  is Codex's final message. `touchedFiles` lists only patch edits, not files
  created through the shell.
- The runtime's `--background` detaches and returns a job id; results then
  come only from `status` and `result`, which costs Claude tokens to poll.
  The lane runs `task` in the foreground instead and relies on Claude Code's
  background Bash with a two-hour timeout. A run ends with the Claude
  session; see "State dir and SessionEnd" below.
- Tasks run with `approvalPolicy: never`. Spike, 2026-11-28, in a linked
  worktree: Codex could create files, but `git commit` failed
  (`.git/worktrees/<name>/index.lock`: read-only file system) and the network
  was unreachable. So Codex leaves changes uncommitted, and any check that
  needs the network belongs to Claude.
- The runtime's own review commands bring their own prompts and output
  schema, so the lane does not expose them.

## Approaches considered

1. **Keep the runtime, rewrite the wrapper, in a git fork.** Chosen. Upstream
   merges stay clean; only about 1,000 lines of opinionated agent, command,
   skill and hook text are replaced.
2. **Full rework, runtime included.** Most control, but about 5,400 lines of
   protocol code to maintain against a fast-moving CLI. Rejected on
   maintenance cost.
3. **No fork; a Subpowers agent calling the installed upstream script.**
   Least code, but it depends on a versioned cache path, and the upstream
   wrapper keeps prompting Claude to delegate proactively. Rejected.

## Design

### Layout

```text
plugins/codex/                  path kept for clean merges
  .claude-plugin/plugin.json    name: codex
  scripts/, schemas/, prompts/  upstream, unchanged (schemas/ and prompts/ unused)
  bin/codex-lane                thin wrapper: run task, project the result
  skills/delegating-to-codex/   the Coordinator's handoff procedure
  hooks/hooks.json              SessionStart/SessionEnd lifecycle only
README.md                       this file
```

### Claude side

The `delegating-to-codex` skill is the handoff procedure: write an
`ASSIGNMENT`, create a worktree, run the wrapper, read only the projection,
re-run the checks, then merge, follow up once, or take over. It is for a
Coordinator working in its own context, so there is no subagent and no extra
model hop to rewrite the prompt. The `ASSIGNMENT` and `HANDOFF` contract
lives in `subpowers:using-subpowers` and `subpowers:worker`; it is not
repeated here.

### Wrapper: `bin/codex-lane`

- Accepts only `--which` and `task`; anything else exits 2. `task` passes
  through to `scripts/codex-companion.mjs` with `--json`. Defaults,
  overridable: `--model gpt-6.2-sol --effort medium`.
- It saves the full JSON outside the worktree and prints a projection:
  `status:`, `thread:`, `result:` (path to the full JSON), a
  `--- final message ---` block, and a `--- changes ---` block with
  `git status --porcelain` and `git diff --stat`.
- It refuses `--write` unless `--cwd` is a linked worktree, which enforces
  the worktree anti-goal. `--which` prints the resolved companion path.
- On any failure it prints the error, the saved result path, the newest
  companion job log path and that log's last 20 lines, and no projection.
  A relative `--prompt-file` resolves against the caller's directory.
- Exit codes: 2 for a usage error, a refusal, or a missing prompt file; 1 for
  non-JSON output or a failed status; 129, 130 or 143 when interrupted by
  HUP, INT or TERM; otherwise the companion's own exit code.
- After each run it stops the broker for its workspace, so run one Codex lane
  per worktree at a time.
- Environment: `CODEX_LANE_COMPANION` overrides the companion path (tests);
  `CODEX_LANE_STATE` overrides the save directory (default
  `${XDG_STATE_HOME:-$HOME/.local/state}/codex-lane/`).

### Codex side

Subpowers' Codex plugin is installed into Codex, so Codex loads
`subpowers:worker` and the shared contract natively. The `HANDOFF` is
Codex's final message; the worker contract sets its length and the skill asks
for under 20 lines.

### Review

A review is a read-only `codex-lane task` (no `--write`) whose `ASSIGNMENT`
Claude writes from `subpowers:reviewer`. Review prompting lives in Subpowers,
not in this plugin.

### State dir and SessionEnd

Observed 2026-11-28 with Claude Code 2.1.332, loading the fork with
`claude -p --plugin-dir` and starting `codex-lane task` in background Bash:

- Inside a Claude Code session, the `SessionStart` hook writes
  `CLAUDE_PLUGIN_DATA` into the session environment, so the wrapper's jobs
  use the same state dir as the hooks:
  `$CLAUDE_PLUGIN_DATA/state/<workspace>-<hash>`. Outside a session the
  wrapper falls back to `$TMPDIR/codex-companion`. Both the wrapper and the
  hooks key state by workspace, and a lane's workspace is its worktree.
- `SessionEnd` looks for jobs and a broker under the session's own `cwd`, not
  under the lane's `--cwd`, so it does not find a worktree's job.
- A run still does not outlive its session. Interrupting `claude -p` (it
  does not exit on its own while a background command runs) ended the
  wrapper, companion, broker and Codex process within a second, left no
  broker, and never produced the task's output file. The job record stayed
  `running` with a dead pid. Whether the hook or Claude Code killed the
  processes was not separated.
- `codex-lane task --resume-last` found the previous thread in the same
  worktree and state dir, after a run that finished.
- After an interrupted run (timeout, TaskStop, SIGTERM) the job record stays
  `running`. In the same session `--resume-last` then fails with an error
  that points at `/codex:status`, which this fork removed; in a new session
  it finds no thread. Follow up only after an uninterrupted run in the same
  session; otherwise start a fresh task. Adding a cancel path to the wrapper
  is left for later.

## Differences from upstream

Deleted:

- `plugins/codex/agents/codex-rescue.md`
- `plugins/codex/commands/` (all eight commands)
- `plugins/codex/skills/codex-cli-runtime`, `gpt-5-4-prompting`,
  `codex-result-handling`
- the `Stop` entry in `plugins/codex/hooks/hooks.json`, and the test cases
  that read the deleted files or the upstream README

Added:

- `plugins/codex/bin/codex-lane` (which also stops the workspace's broker
  after each run) and `tests/codex-lane.test.mjs`
- `plugins/codex/skills/delegating-to-codex/SKILL.md`
- this README and a fork entry in `plugins/codex/CHANGELOG.md`

Changed: `plugins/codex/hooks/hooks.json` (description and `Stop` removal),
the description and version (`1.0.6-subpowers.1`) in
`plugins/codex/.claude-plugin/plugin.json`, and `tests/helpers.mjs`, which now
shuts down brokers and removes temp directories after each test file.
Nothing is renamed. LICENSE and NOTICE are kept.

`prompts/` and `schemas/` are kept byte-identical to upstream so merges stay
clean, but nothing in the fork uses them: the wrapper accepts only `--which`
and `task`, so the runtime's review commands are unreachable from the lane.
The runtime's `setup --enable-review-gate` and `stop-review-gate-hook.mjs` remain in
`scripts/` but do nothing without the `Stop` hook, so the stop-time gate is
not available; do not enable it.

## Merging upstream

```bash
git fetch upstream
git merge upstream/main
env -u CLAUDE_PLUGIN_DATA -u CODEX_COMPANION_SESSION_ID \
    -u CODEX_COMPANION_TRANSCRIPT_PATH npm test
git diff --quiet upstream/main -- plugins/codex/scripts plugins/codex/schemas \
    plugins/codex/prompts LICENSE NOTICE
```

Resolve conflicts only in wrapper files (the list above). The last command
must exit 0; if it does not, a runtime file diverged and the merge is wrong.
Run the tests with the three variables unset: inside a Claude Code session
they point at an installed plugin's state and make three or four upstream
status, result and state-dir tests fail, because those assume the variables
are unset. The lane's own tests do not depend on them.

## Known issues

- Upstream's tests leave brokers and fake app-server processes running
  (`node /tmp/codex-plugin-test-*/codex app-server`) plus temp directories.
  This is an upstream problem. The fork's `tests/helpers.mjs` tears them down
  after each test file; upstream does not.

## Install

The fork is installed through an entry in the author's `jamzhu` marketplace
as `codex@jamzhu`. It registers the same `codex:` names as
`codex@openai-codex`, so the upstream plugin must go first.

Requirements: Node.js 18.18 or later; git 2.31 or later (the wrapper uses
`--path-format=absolute`); GNU `readlink` (`-e`), so Linux, not macOS; Codex
installed and logged in (`npm install -g @openai/codex`, then `codex login`).

Order:

1. Merge the fork PR into `main` of `jameslzhu/codex-plugin-cc`.
2. Merge the agents repo's `feat/codex-marketplace` (the marketplace entry,
   which points at the fork's `main`) and run `chezmoi apply`.
3. `claude plugin marketplace update jamzhu`.
4. Disable or uninstall `codex@openai-codex`.
5. `claude plugin install codex@jamzhu`.

Codex also needs Subpowers so it loads `subpowers:worker` natively:

```bash
codex plugin marketplace add ~/.agents
codex plugin add subpowers@jamzhu
```

## License

Apache-2.0, as upstream; see `LICENSE` and `NOTICE`. Changed files are listed
under "Differences from upstream" and in `plugins/codex/CHANGELOG.md`.
