### Fixed

- **`hippo policy` reads a date without a time as your own day.** It read the date as a UTC day. In the evening west of UTC, a policy made today was missing from `hippo policy asof <today>`. A date with a time is read as before.
- **`--since` with today's date works in the morning east of UTC.** `hippo github backfill`, `hippo slack backfill` and `hippo audit list` now read a date without a time as your own day, not as a UTC day.
