### Added

- **A chat start loads the rules that a git pull brought.** A team that keeps `.hippo` in git got a teammate's new rule only after `hippo init`. Now the start hook of Claude Code reads in the memory files that are new and the same as on `origin/HEAD`, then prints the rules. It reads for about 2 seconds, and the next chat starts read the rest. It leaves out a file that holds a sentence you deleted or rejected in that store. A sentence of one or two words counts only when it is the whole text. When Hippo knows each file, it starts no git process.

No ledger row: the fix mends this feature before its first release.
