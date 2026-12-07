### Added

- **The nightly run replays the 44 planted defects, and a PR check keeps each plant patch applicable.** `nightly.yml` has a `plants` job that runs `npm run replay -- --json --proved`. It fails when a proved plant leaves its test green or when a replay cannot run, and `notify` opens or updates the "Nightly CI failed" issue when `ci`, `token-eval` or `plants` fails or is cancelled by a timeout. A manual run takes a `plants_timeout` input in minutes (default 120). `node scripts/defects/replay.mjs --check-patches` runs the apply check on each proved plant patch, and the `checks` job of `ci.yml` runs it: a patch that no longer applies fails the PR with the patch name, the `git apply` error and a `Fix:` line that says how to refresh it. `replay.mjs --proved` replays only proved rows. `tests/property/README.md` says what happens when two PRs that pass alone leave a patch stale after both merge.

### Fixed

- **The D-0019 plant patch applies to the current code again.** It put back the shared-store check in `sqliteReach`, and a later edit of the same hunk made `git apply` refuse it. It plants the same bug, and `npm run replay -- D-0019` proves it.
