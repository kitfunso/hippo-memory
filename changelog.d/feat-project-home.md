### Added

- **A project write gate can name the scope a note lands in.** `projectWriteGate` may answer `{ scope }`: the write runs, and an open note lands in that restricted scope. A named restricted scope and a personal note stay where they are. A caller who cannot read that scope gets 403. A scope that no team can hold answers 500. The automatic capture functions do not use the scope yet.
- **The gate gets the project's `aliases`.** `ProjectWriteCall.aliases` holds the other names of a new note's project. It is empty for a write to a saved memory.
- **A remember answer names the restricted scope the note took,** with or without a gate. `RememberResult.scope` is set, and `hippo_remember` ends its line with it.
- **Two audit ops, `project_map` and `project_unmap`,** for an add-on that binds projects to teams.
