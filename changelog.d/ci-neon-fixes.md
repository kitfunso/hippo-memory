### Changed

- **The CI shard balance gate now fails.** `scripts/ci/check-shards.mjs` fails the `coverage` job when the slowest test shard takes more than 1.15 times the mean; before, it printed the ratio and passed. `tests/timings.json` is refreshed from the newest green master run, so every unit test file has a time. The token-eval shards use vitest's own count-based split, since no eval file has a time in that file.
- **`job-graph.mjs` follows GitHub's rules for skipped needs.** A job whose need is skipped runs only when its `if` says `always()`; `failure()` and `cancelled()` are false when nothing failed or was cancelled. A cancelled job counts as not run in `--check-run`, and a called workflow keeps its path after `.github/workflows/`.
