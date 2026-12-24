### Fixed

- **`hippo audit --fix --global` now removes memories from the global store only.** It checked and removed memories of the project, and `hippo audit prune --global` deleted the project's audit rows. Each form of `hippo audit` now uses the store and the tenant that you name. `--json` without `list`, `prune` or `repair` stops with an error, since that form prints text.
