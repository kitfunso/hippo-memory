### Added

- **What you type is saved when a reply ends, not only when the chat ends.** In Claude Code, Codex and the Copilot CLI a chat that dies keeps your decisions, rules and messages up to its last finished reply; run `hippo hook install claude-code` or `hippo hook install codex` once to add the hook (in Codex, trust it in `/hooks`), and `hippo doctor` says if it is missing. Hippo now sets up 10 hook entries for Claude Code (9 before) and 5 for Codex (4 before). A chat does not get its own notes back in its prompts, apart from pinned rules.
- **A long backlog is read whole.** A save or an end that meets more than 20 typed messages takes rules and decisions from all of them, in runs of 20, and an end still reads only the agent's last 10 replies. With `capture.followUpRules` set to `model` (off by default), the model then gets every later turn of yours and not only the last 20, in one call for each run.

### Known limitations

- What you typed after the last finished reply is not saved when the chat dies. In the Copilot CLI a first reply that takes less than about 0.3 seconds is not saved either; the next one is.
- With `capture.followUpRules` set to `model` (off by default), a message that you delete in the middle of a chat comes back when the chat ends ([#1695](https://github.com/kitfunso/hippo-memory/pull/1695)).
- OpenCode, OpenClaw, Pi, Hermes and Cursor save as before. After a compaction, Codex does not get its own unpinned decision back by itself; `hippo recall` finds it.

No ledger row: review of this change found the faults before any release.
