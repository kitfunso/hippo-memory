### Fixed

- **The duplicate-candidate sort in sleep orders a NULL id first.** `memories.id` has no NOT NULL, and `byCreatedThenId` compared ids with `<` and `>`, so two rows with the same `created` and a NULL id had no total order. A NULL id now sorts before every text id, as it does in SQLite, and two NULL ids compare equal. `tests/invariants/sort-total-order.test.ts` adds a grid with NULL ids, and the I-0429 catalogue row names the real comparison.

### Internal

- **The build fails when a CLI verb loads more dist modules than it does today.** `check-cli-start` now has a ceiling row for each of the 81 verbs, and fails when a verb is added or removed without its row.
- **The request-path timing check counts the four FTS replay cases in the prompt hook path:** one store, two stores, mixed tenant and scope, and a store with 5% of rows visible.
- **The FTS search-path test checks the live top query.** `EXPLAIN QUERY PLAN` on the SQL the store runs shows where it sorts, a count on that same SQL shows that only the limit reaches the content sort, and the property test now checks the trials with no match.
