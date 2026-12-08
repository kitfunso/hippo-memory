### Internal

- **The raw-row sleep property no longer fails when memory value rescues a plain row.** The property shares one store across its runs, so raw rows pile up past the 10-row floor where memory value rescue turns on, and replay (seeded from the sleep clock second) can lift a fresh plain row into the top 30%. Sleep keeps that row on purpose. The property now expects a plain row to stay only when sleep reports it rescued; no raw row was ever deleted.
