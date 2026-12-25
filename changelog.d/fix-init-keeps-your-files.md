### Fixed

- **Hook install and uninstall keep the text of your AGENTS.md.** Uninstall removed blank lines, and install mixed line ends.
- **The session-end command in `AGENTS.md` now runs in PowerShell and in `sh`.** Both refused the old form, so nothing was saved. `hippo init` updates a block that you did not edit.
- **No more repair warning for an `opencode.json` with comments.** OpenCode allows comments there. Hippo now warns only when the file names a hippo command.
- **A config file saved with a byte order mark loads.** Every command stopped on it.
- **Several `hippo init` runs at once keep every project in the daily run.** One of two was lost.
- **`hippo init --scan` goes on after a repository it cannot read.** One broken config file stopped the scan, and the rest got no store or hooks.
- **`hippo init --days` works for one project.** It always read 30 days.
