### Fixed

- **`--since` with today's date works in the morning east of UTC.** `hippo github backfill`, `hippo slack backfill` and `hippo audit list` now read a date without a time as your own day, not as a UTC day.
