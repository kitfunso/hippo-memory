### Added

- **What you type is saved when a reply ends, not only when the chat ends.** In Claude Code, Codex and the Copilot CLI a chat that dies keeps your decisions, rules and messages up to its last finished reply; run `hippo hook install claude-code` or `hippo hook install codex` once to add the hook (in Codex, trust it in `/hooks`), and `hippo doctor` says if it is missing. A chat does not get its own notes back in its prompts, apart from pinned rules.
