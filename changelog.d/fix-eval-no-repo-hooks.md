### Fixed

- **The token eval no longer checks out a task repository's `.claude/settings.json` or `settings.local.json`.** Hooks committed there started inside the session under test, and the blind author now also refuses such a work folder and starts the Claude Code found on PATH.
