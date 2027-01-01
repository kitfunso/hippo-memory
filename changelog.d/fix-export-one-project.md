### Fixed

- **`hippo export --project <name>` writes the memories of that project and nothing else.** hippo used to ignore the option, print a warning and export every project. It works in JSON and markdown. The name must match one that `hippo projects list` prints. A missing name or a name with no memories ends with an error, and hippo writes no file. `--global` now exports the global store, where it used to export the project store.

No ledger row: the option never existed, so no earlier fix came undone.
