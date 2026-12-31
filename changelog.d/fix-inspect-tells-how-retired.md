### Fixed

- **`hippo inspect` now tells when, by whom and why a memory was retired, and what replaced it.** It covers a memory that a supersede, an invalidation or a new decision retired, one that a Slack or GitHub edit or delete removed, and a duplicate that sleep removed. Before, it showed at most the id of the replacement, or `Memory not found`. A fact that hippo did not store reads `not recorded`.
- **A text that was edited or deleted at its source stays hidden.** `inspect` says so. It tells this only to an admin who reads the folder's own store.
