### Fixed

- **Hippo stops before changing notes if you type an extra word or leave an option without a value.** Typing `dry-run` without the dashes could delete a note during `resolve` or merge projects for real. Hippo now names the unexpected word. The same check protects `import --vault`, `import --agents`, `learn`, `setup`, `capture`, `share --auto`, `brief refresh` and `goal complete`. A `--tenant` with no value or an empty one also stops `audit prune` before it can prune your own log.
