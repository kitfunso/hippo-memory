### Added

- **`node scripts/checks/check-update-reasons.mjs --list` shows each store write that can drop history.** The check reads each UPDATE, DELETE, INSERT OR REPLACE and ON CONFLICT DO UPDATE in the string and template literals of `src`, outside `src/db/migrations`. It keys each write by its writer, verb, table and first column. Without `docs/store-updates.json`, `--list` shows every write as "no entry". A message that only holds the word UPDATE is not a write. The check runs in no CI job yet.
