# Changelog

## Unreleased (fork jameslzhu/codex-plugin-cc, from upstream 1.0.6)

- Remove the upstream wrapper: the `codex-rescue` agent, all commands, the
  `codex-cli-runtime`, `gpt-5-4-prompting` and `codex-result-handling`
  skills, and the `Stop` review-gate hook.
- Add `bin/codex-lane` and the `delegating-to-codex` skill for Subpowers
  Coordinators.
- Replace `README.md` with the lane design and fork notes; update the plugin
  description. Runtime files are unchanged from upstream.

## 1.0.0

- Initial version of the Codex plugin for Claude Code
