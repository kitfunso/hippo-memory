### Added

- **`GET /api/lessons` lists what your agents learned in the last 7 or 30 days, for the dashboard's Lessons view.** Each live, non-raw memory shows its origin (a rule you stated, a failed command, saved on purpose, from a teammate, or found automatically), its project, its recalls and its creation time. A failed-command lesson also shows how many times, and in how many later sessions, its failure came back; the count uses the repeat rule `hippo failures` uses and is a count, never a rate. The page carries a tally of all five origins, whichever origins the request asks for, and at most 500 rows of one snapshot. The query takes `days` (7 or 30), `origins` (a comma list, `auto` off by default), `limit` (1 to 500, default 50) and `fresh=1`; a bad value answers 400. `storeEmpty` says when the tenant holds no live memory, from the same snapshot, so the view can tell an empty store from an empty window. A store with no `hippo.db` answers an empty page with `storeEmpty` true.
- **`README.md` tells a user to open `.hippo/` as an Obsidian vault.** Each memory's fields show as properties, and an edit in Obsidian does not reach the store.

### Changed

- **The failure signature and the rated outcomes moved to `src/base`.** `failureSignature` and `failureHash` now live in `src/base/records/failure-signature.ts`, and `RATED_OUTCOMES` in `src/base/records/failure-repeats.ts`, so the dashboard read and the failure log count a repeat by one definition. `scripts/z10-reconstruct.mjs` loads `dist/base/records/failure-signature.js`. No behaviour change.
