### Added

- **A new chat learns of the last chat's handoff, once.** At its first prompt, Claude Code and Codex get one line that names another chat's unfinished handoff and the command that shows it.

### Changed

- **A chat leaves its handoff when each reply ends.** A chat that dies, or is still open, can be picked up in another agent. The handoff keeps your first message and your newest one.
- **A chat never gets its own handoff back.** `hippo context`, `hippo handoff latest` and `hippo session resume` look to another chat first.
- **A private chat leaves no handoff.** When a message you type asks for privacy, hippo writes none and deletes the ones it took from that chat. "Keep this private" counts. A limit such as "no public method" or "nowhere public until I say" does not: your next chat needs it.

No ledger row: a new feature, not the repair of a defect.
