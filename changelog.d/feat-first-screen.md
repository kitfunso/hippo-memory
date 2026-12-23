### Added

- `hippo init` lists up to five lessons it learned from git, each with its id, and the `hippo reject` command that removes one.

### Changed

- `hippo init` sets up GitHub Copilot when a VS Code User folder exists, not only when the Copilot CLI is installed, so it can create `~/.copilot` for a person who does not use Copilot. It names each file it wrote; `hippo hook uninstall copilot` removes what hippo wrote.
- Copilot install always writes `mcp-config.json` and `copilot-instructions.md`, which Copilot sessions in VS Code read.

### Security

- Opening an incident refuses a linked memory that the caller cannot read, with the same answer as for an id that does not exist.

### Fixed

- `hippo_assemble` in a project of a team returns that team's talk, which it answered as "no rows" before.
- Two hooks that meet the same failure at one moment now save one lesson. Both still log it, so the failure log and the audit log each hold two rows.
