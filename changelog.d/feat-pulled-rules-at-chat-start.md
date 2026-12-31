### Added

- **A chat start loads the rules that a git pull brought.** A team that keeps `.hippo` in git got a teammate's new rule only after `hippo init`. Now the start hook of Claude Code reads in the memory files that are new and the same as on `origin/HEAD`, then prints the rules. It leaves out text that you deleted or rejected. It starts no git process when nothing is new.
