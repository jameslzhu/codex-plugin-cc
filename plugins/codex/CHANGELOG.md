# Changelog

## Unreleased (fork jameslzhu/codex-plugin-cc, from upstream 1.0.6)

- Remove the upstream wrapper: the `codex-rescue` agent, all commands, the
  `codex-cli-runtime`, `gpt-5-4-prompting` and `codex-result-handling`
  skills, and the `Stop` review-gate hook.
- Add `bin/codex-lane` and the `delegating-to-codex` skill for Subpowers
  Coordinators. The wrapper stops the workspace's broker after each run.
- `tests/helpers.mjs` shuts down brokers and removes temp directories after
  each test file, so `npm test` no longer leaves processes or directories.
- The wrapper accepts only `--which` and `task`: the review
  subcommand and its review model default are removed so the plugin carries
  no prompting. A review is a read-only `task` with a Subpowers reviewer
  `ASSIGNMENT`. `schemas/` and `prompts/` stay byte-identical but unused.
- Set the plugin version to `1.0.6-subpowers.1`.
- Replace `README.md` with the lane design and fork notes; update the plugin
  description. Runtime files are unchanged from upstream.

## 1.0.0

- Initial version of the Codex plugin for Claude Code
