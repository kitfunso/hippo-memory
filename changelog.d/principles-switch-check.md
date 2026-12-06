### Added

- **CI fails on a switch that misses a member of a closed union.** `scripts/checks/check-switch-exhaustive.mjs` reads each `switch` in `src` whose value is a union of literal types or enum members, also one that `tsc` already proves through a return type. It prints `<path>:<line> <expr> has no case for '<member>'` for each member with no `case`, and a line for a `default:` that does not call `assertNever`. It exits 1 on a hit. `--report` prints the same lines and exits 0. A run that reads no closed-union switch fails, so a broken read never passes on zero counts. The new `assertNever(value: never): never` in `src/base/util/assert-never.ts` throws an error that names the value. Tests plant a missed member, a missed member under an inferred return type and a default without `assertNever`, and run the command for its exit codes.
- **A test fails when a gate in `scripts/checks/README.md` has no caller.** `tests/scripts/check-gates-wired.test.ts` checks that each gate runs in `ci.yml`, directly or through an `npm run` script (it resolves the script through `package.json`). A gate that runs only in `prepublishOnly` is marked Publish-only in the README, and the test checks that `prepublishOnly` runs it. Three gates carry the mark: `check-em-dashes-in-release-notes.mjs`, `check-migration-line.mjs` and `check-tests-pass.mjs`.

### Changed

- **`check-token-drift.mjs` runs in the checks job.** It had no caller in `ci.yml`. It reports no drift today.
- **Three switches end in `assertNever`.** `sleepEventLine`, `editRefusalError` and `llmFailureFields` now name each member of their union, so a new member is a compile error there and not a fall into `default`. No output changes. `assert-never.js` joins the shared start path in `scripts/checks/cli-start-baseline.json`.
