### Fixed

- **`hippo audit` refuses a word that it does not read.** `hippo audit --fix dry-run`, with the dashes forgotten, removed memories for real. `audit prune` and `audit repair --apply` ran for real there too.
- **A command that removes memories refuses flags that come as one quoted word.** An example is `hippo audit --fix "--dry-run --json"`. For a text that starts with the name of a flag, put `--` before it, as in `hippo supersede <id> -- "--json is the default"`.
