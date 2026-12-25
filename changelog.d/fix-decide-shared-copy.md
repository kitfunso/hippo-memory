### Fixed

- **`hippo decide --supersedes` removes the shared copy of the replaced memory from the global store, and sleep does not share the old text again.** When a shared copy went, the reply prints the `hippo share` command for the new decision.
