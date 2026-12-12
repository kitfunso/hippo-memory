### Fixed

- **A store-kit adapter without `mergeSearchIndex` compiles again.** `Consolidation.mergeSearchIndex` is optional, as `claimSleep` is, and sleep skips the index merge on a store that does not have it.
- **Sleep no longer logs a merge failure on a store that runs without FTS5.** The merge checks that full-text search is on before it counts the index segments, as the drift check does.
- **One search spends one phrase work budget.** When the 1.5 x limit read of the top rows cannot prove its answer, the 3 x limit read spends what is left of the same budget and falls back to the SQL ranking when it runs out. Before, each read had its own budget, so one search could do twice the documented work.
- **`hippo sleep --dry-run` no longer counts a faded memory twice when dormant storage is on.** Under the default config a faded memory moves to dormant storage instead of being deleted. The dry run now leaves those memories out of dedup and the audit, so its preview matches the real sleep.
- **`assemble` sets `truncated` from the same read that picks the window.** It reads one key past `rowCap`, so a row deleted or made private before the count can no longer hide that older rows were cut.
