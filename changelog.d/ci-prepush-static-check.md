### Added

- **A pre-push hook runs the static checks of CI before a push leaves your machine.** `scripts/git-hooks/pre-push` runs the steps of the `checks` job in `ci.yml`, plus the build, the test type check and the declaration check, six at a time. On Windows it runs them in Git's own bash. It reads the step list from `ci.yml`, so the hook and CI cannot drift. It skips the dependency audit, which needs the network, and it names every step it leaves to CI. A failed check stops the push and prints its output. An error in the hook itself (no `node_modules`, no `bash`, a step over 300 s) prints one line and lets the push go on. Turn it on once per clone with `git config core.hooksPath scripts/git-hooks`.

### Changed

- **A new test file with no time in `tests/timings.json` now gives a warning in the `coverage` job, not a failure.** `scripts/ci/check-timings.mjs` prints one warning for each problem (a missing time, or shards that are out of balance) and exits 0. The release PR refreshes `tests/timings.json` from the newest green CI run on master.
- **Token eval and the Windows hooks lane run on a push to master, not on a PR.** A PR still runs the micro-eval job.
