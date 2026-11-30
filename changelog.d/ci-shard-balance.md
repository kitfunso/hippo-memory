### Changed

- **The unit-test shards split by measured file time, not by file hash.** In one CI run the three Ubuntu shards ran 205 s, 235 s and 312 s, because a hash split puts slow files together by chance. `tests/timings.json` holds each test file's time (environment setup, prepare, collect, setup and test time) from one CI run, and `TimeShardSequencer` (`tests/_time-shards.ts`) deals the files to the shards longest first, so each shard gets the same summed time. The Ubuntu `test` job now runs four shards. The `coverage` job fails when a shard's blob or time file is missing, reports the slowest shard over the mean, and uploads a fresh `test-timings` artifact from `scripts/ci/timings-reporter.mjs`, which also prints the shard totals its run predicts. Refresh the committed file with `gh run download <run id> -n test-timings -D tests`.

### Fixed

- **`summaries-batch-children.test.ts` seeds its rows without writing 867 markdown mirror files.** The test reads rows only, and on a Windows runner it took 6.1 s against its 5 s limit. It now writes the rows in one transaction with `writeEntryDbOnly`, the row writer `writeEntriesTogether` calls, and keeps every check.
