### Fixed

- **A failed shell command is now saved as the line that names its error.** The memory held the first 200 characters of the output, often a file listing. It now holds the last error line and what follows it, for Bash and PowerShell. A failed command with no such line is logged as quiet and not saved, unless its exit code says it crashed or was killed.
- **A pull request is linked to its session when a later command in the same call fails.** The address must stand alone on its line, and the call must run `gh` once, for the create.
