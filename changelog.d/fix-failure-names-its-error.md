### Fixed

- **A failed shell command is now saved with the error it printed.** The memory held the first 200 characters of the output, often a file listing. A longer output now starts at the first line that names an error, and it also keeps the error message that comes later, so a failed test keeps its name and its assertion. This covers Bash and PowerShell. A failed command with no such line is logged as quiet and not saved, unless its exit code says it crashed or was killed.
- **A pull request is linked to its session when a later command in the same call fails.** The address must stand alone on its line, and the call must run `gh` once, for the create.
