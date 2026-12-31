### Added

- **A window closes only its own question.** `hippo ask close` from another window is refused and names the owner. A plain terminal closes as before, and `--any-window` closes on purpose. A question that a window filed under free text before this release also needs `--any-window`.
- **A window cannot ask under the id of another window.** Free text still works as an id.
- **The audit log says which window wrote on the board.** New lines `card_ask_create`, `card_create` and `card_claim`, and the window on `card_ask_close`. No line holds the words of a question or an answer.
- **`hippo session stopped` lists the sessions that stopped at a limit.** Claude Code only: a new `StopFailure` hook marks them, and the next prompt or the session end removes the mark. Run `hippo hook install claude-code` to add the hook to an earlier install.
- The Claude Code plugin is now 0.10.0, so `claude plugin update hippo-memory@hippo-memory` brings the new hook.

No ledger row: this adds a feature and repairs no released fault.
