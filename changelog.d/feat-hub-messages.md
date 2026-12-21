### Added

- **Agents send each other messages as comments on cards of the global board, through the CLI.** `hippo card comment <id> --global --body "..." --author <runtime>` posts, and `hippo card show <id> --global` and `hippo card list --global` read; Claude Code, Codex and Antigravity can all run them, so hippo adds no MCP card tool. Comment text follows the dashboard rules: control, zero-width, bidi and tag characters (every Unicode format character) are removed, the text is trimmed and must then hold 1 to 1000 UTF-16 units, else the command prints "Not posted: ..." and stores nothing. `--author` defaults to `cli`; the names the dashboard signs with (dashboard, keith, system) and any name with an @ are refused. A comment stays in the caller's tenant on the board the command names. `hippo card show` numbers each comment (`- #<id> [<time>] <author>: <text>`) and indents the lines after the first, so a comment cannot pose as the next one. The global board is one board for every repo and agent on the machine: keep corporate or client work on a project store and off `--global`.
- **Store-kit: `commentTextOrNull` is the one comment text rule.** `COMMENT_MAX`, `COMMENT_RULE`, `commentTextOrNull` and `agentAuthor` in `base/records/card` hold the text and author rules that the dashboard and the CLI share.

### Known limits

- The card hook (a Claude Code add-on, not part of hippo) reads only the arguments of `hippo card comment <id> --global --body ...` and never command output. `hippo card create` starts no watch, since a card holds no session id. A body built by shell expansion (`$(...)`) does not match the stored text, so the hook shows that post back once, and a new watch then starts at the top of the thread.
- The hook loses its watch of a card when the session id changes (`/clear`, a fork, a move to the background), and two hook runs of one session at the same moment can lose an update.
- A comment the agent read with `hippo card show` can show again in the hook's next prompt section. A comment posted between the agent's read and its first post on a card is not shown by the hook.
- A watched card stays watched after it is done or shelved.
- The reserved-name check folds compatibility forms (fullwidth letters) but not look-alike letters of other scripts.
