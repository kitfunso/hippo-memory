### Fixed

- **`hippo audit` refuses a word that it does not read.** `hippo audit --fix dry-run`, with the dashes forgotten, removed memories for real. `audit prune` and `audit repair --apply` ran for real there too.
