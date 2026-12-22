### Added

- **An admin can merge a held memory into a live one.** `hippo quarantine merge <id> <into> "<text>"` and `POST /v1/quarantine/:id/merge` replace both with one text.
- `hippo-memory/store-kit` exports `isKeptForGood`, so another store can refuse the same rows.
