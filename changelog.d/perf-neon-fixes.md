### Performance

- **Recall skips the FTS top-rows query when few of the newest matches are visible to the caller.** Before the top query runs, a sample of the 32 newest FTS matches counts how many pass the tenant, scope, archive and superseded filters. When fewer than one in six pass, the top rows could not fill the limit, so the query goes straight to the full sort and the back-off for that filter set starts. After a top query that read a full window and was not cut down by the filters, the same handle skips the sample for that filter set. The rows and their order do not change. On copies of a real store, one recall on a new handle (median of 20 runs per query, base and head in turn) took 44.1 ms before and 34.2 ms after where 5% of rows are visible, and 14.0 ms before and 14.7 ms after where most rows are visible. `benchmarks/speed/fts-replay.mjs` models the sample in its `adaptive` route.

### Fixed

- **The duplicate-candidate sort in sleep orders a NULL id first.** `memories.id` has no NOT NULL, and `byCreatedThenId` compared ids with `<` and `>`, so two rows with the same `created` and a NULL id had no total order. A NULL id now sorts before every text id, as it does in SQLite, and two NULL ids compare equal. `tests/invariants/sort-total-order.test.ts` adds a grid with NULL ids, and the I-0429 catalogue row names the real comparison.

### Internal

- **The build fails when a CLI verb loads more dist modules than it does today.** `check-cli-start` now has a ceiling row for each of the 81 verbs, and fails when a verb is added or removed without its row.
- **The request-path timing check counts the four FTS replay cases in the prompt hook path:** one store, two stores, mixed tenant and scope, and a store with 5% of rows visible.
- **The FTS search-path test counts the sorts of the live top query** with `EXPLAIN QUERY PLAN` on the SQL the store runs, and its property test now checks the trials with no match.
