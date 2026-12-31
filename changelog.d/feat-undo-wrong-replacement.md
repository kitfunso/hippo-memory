### Added

- Run `hippo supersede --undo <id>` with either id to take back your last replacement. Hippo restores the old memory and its remaining facts. It removes the new memory as `hippo forget` would, so the end of a chat does not save that text again. Copies that hippo saved from a chat after the replacement go too. If someone changed a memory since then, hippo stops and says why. If a memory faded since, hippo names the restore to run first. Automatic replacements and replacements made by older versions cannot be undone.
- Undo does not share the old memory with your other projects again by itself. It prints the command for that: `hippo share <old-id> --force`.
- Give the id of a sleep merge to remove it and give the remaining sources at least their earlier half-lives. Older merges and merges approved in review work too. Hippo leaves a merge alone when it waits for review, was rejected, or when someone pinned, edited, invalidated or replaced it. You cannot undo a merge after you forget it, or after a source is gone for good with no memory left that holds its text.

### Changed

- The replacement record keeps the earlier confidence and half-life of each fact it marked stale. It contains no memory text. Undo uses the ordinary `remember` and `forget` records.

No ledger row: a new command, and no past bug comes back without it.
