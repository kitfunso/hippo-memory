### Added

- **What you type is saved when a reply ends, not only when the chat ends.** In Claude Code, Codex and the Copilot CLI a chat that dies keeps your decisions, rules and messages up to its last finished reply; run `hippo hook install claude-code` or `hippo hook install codex` once to add the hook (in Codex, trust it in `/hooks`), and `hippo doctor` says if it is missing. Hippo now sets up 10 hook entries for Claude Code (9 before) and 5 for Codex (4 before). A chat does not get its own notes back in its prompts, apart from pinned rules.
- **A long backlog is read whole.** A save or an end that meets more than 20 typed messages takes rules and decisions from all of them, in runs of 20, and an end still reads only the agent's last 10 replies. With `capture.followUpRules` set to `model` (off by default), the model then gets every later turn of yours and not only the last 20, in one call for each run.

No ledger row: review of this change found the faults before any release.
