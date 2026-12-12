### Fixed

- **The research scripts stay on the store reach of the CLI.** When a project's config sets `sharedStore: true`, the default recall rows leave out the operator's global store, as `hippo recall` does, so the corpus builders no longer read or send those memories. `jev-score-store` now stops with an error on an option it does not take, such as `--db`, instead of falling back to the global store, and it reads `--root=DIR` as well as `--root DIR`.
