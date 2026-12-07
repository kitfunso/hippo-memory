### Performance

- **The command-mode prompt hook loads 497 modules per turn, down from 648.** `hippo context --pinned-only --format additional-context`, which Claude Code runs on each prompt when no `hippo serve` is up, no longer loads the MCP tool table, auto-sleep, git learning or the agent-memory import. Those load when a command that runs them starts. Every command prints what it printed before.
