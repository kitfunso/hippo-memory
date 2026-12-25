### Fixed

- **`hippo policy` and `--as-of` read a date without a time as your own day.** They read it as a UTC day. In the evening west of UTC, a policy made today was missing from `hippo policy asof <today>`, and `hippo recall --as-of <today>` missed a note saved a minute before. A date with a time is read as before.
- **`--since` with today's date works in the morning east of UTC.** `hippo github backfill`, `hippo slack backfill` and `hippo audit list` now read a date without a time as your own day, not as a UTC day.
