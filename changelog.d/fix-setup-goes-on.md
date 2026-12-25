### Fixed

- **`hippo setup` and `hippo init` set up your other tools when one tool fails.** If the Codex launcher or a tool's config file cannot be written, one line says what failed and which command to run after you fix it. `hippo setup` then ends with exit code 1, so an install script sees it; `hippo init` still ends with 0.
