### Internal

- **The CLI start check counts the modules every verb loads in one row.** `check-cli-start` found the 388 dist modules that all 81 verbs load and gives them one ceiling, `SHARED_CORE_CEILING`. Each row in `VERB_CEILINGS` now holds only what that verb loads beyond the core. A PR that adds one shared module raises one row, not 81, and two such PRs conflict on one line. A module added to one verb still fails only that verb's row, and a verb that stops loading a shared module no longer fails the others. `tests/scripts/check-cli-start.test.ts` pins all three cases.
