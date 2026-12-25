### Fixed

- **An empty `DB_PASSWORD=` line no longer takes the next line with it.** `hippo remember` read the value from the line below, so a pasted `.env.example` lost a setting that was no secret. A password that stands alone on a later line is still masked. A later line such as `name=value`, `name:` or `DB_PORT=` counts as the next setting and is kept.
