### Fixed

- **A failed shell command is now saved as the line that names its error.** The memory held the first 200 characters of the output, often a file listing. It now holds the last error line and what follows it, for Bash and PowerShell. A failed command with no such line counts as quiet and is not saved.
- **A pull request is linked to its session when a later command in the same call fails.** The address must stand alone on its line, and a call that says the create failed links nothing.
