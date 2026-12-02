# PR CI keeps the full test suite; test selection is parked

Date: 2026-12-02
Status: accepted
Links: `.github/workflows/ci.yml` (`test`, `coverage`, `ci-ok`); `scripts/ci/ci-gate.mjs`; PR #1398 (8 shards and the `ci-ok` gate); PR #1399 (the gate of the base branch)

## Context

Wall time here is the time from the creation of a `ci.yml` PR run to its last update. Before PR #1398, the last 20 green PR runs (measured on 2 Dec) took a median of 366 s. With 8 shards, the 11 PR runs created between that merge (12:41 UTC) and 13:43 UTC on 2 Dec took a median of 252 s (218 to 286 s).

The next idea was test selection: a nightly run records the files each test reads, and a PR runs only the tests that read the files it changes. A replay used a read map from a full local run of `master` 9217e5b03 (26 Nov 19:52 UTC) on Windows: 1,215 test files, 13 of which failed there; the Linux test shards of `ci.yml` run 1,309, which leaves out the eval tests. Over the 56 merged PRs created after that map, 19 PRs need under 5% of the summed test time and 37 need 85% or more. Selection would still run about 63% of the summed test time and save about 37%. That saving is of summed test time, not of PR wall time, and it is an upper bound, because every blocker below widens a selection.

## Decision

D1. Every PR into `master` runs the full Linux suite of `ci.yml` (all 8 shards, with merged coverage) before it can merge.
- A selected run cannot fail on a test it skips. Without a merge queue, that failure shows only on the `master` push after the merge.
- GitHub refuses a merge queue for this repository: a disabled ruleset with a `merge_queue` rule returns HTTP 422 `Invalid rule 'merge_queue'`, while the same ruleset with a `deletion` rule is accepted. The repository belongs to a personal account.
- The coverage thresholds in `vitest.config.ts` hold for the whole suite, so a selected run cannot keep the coverage gate.
- Rejected: selection with the `master` push as the only backstop. It moves misses onto `master` after the merge.

D2. Test selection opens again when the repository can use a merge queue, for example after a move to an organization. The merge queue then runs the full suite on the merge candidate, and the PR run can select.
- A new plan must close every blocker the plan review found:
  - The recorder must read `file:` URL strings and worker threads, and record on the Linux CI setup.
  - Inputs that Node hooks cannot see need explicit owners: reads inside native child programs, and the packed tarball installed under `node_modules` (for example `tests/surface/surface-snapshot.process.test.ts`).
  - The map must drop the partial reads of a failed test, and map `dist/extensions/*` and `dist/**/*.d.ts` back to their sources.
  - Selection must map snapshot files to their tests, match recursive directory reads and new nested files, list every input of the Vitest setup as a run-all file, and leave out eval tests and deleted tests.
  - A map older than the PR's base commit must widen the run, and the `paths` job must fetch enough history for a merge-base diff.
  - Reading a `nightly.yml` artifact from `ci.yml` needs the API and `actions: read`, which a fork PR may not get. A PR from a fork, and a PR into a branch other than `master` such as `next/**`, whose map is not an ancestor of its base, must run every test.
  - A selection of 0 tests must not reach a bare `vitest run`, which runs every test, and a small one must not leave a shard empty. The coverage and timing checks need a defined mode for a selected run.

D3. The next PR speed work targets the checks job and the coverage path.
- In three 8-shard runs, the last shard ends at 195 to 200 s, coverage at 224 to 235 s, and checks at 226 to 248 s. Checks and coverage end within 16 s of each other, so a cut to checks alone moves the end of the run to coverage.
- `npm run smoke:pack` builds again after the checks job has built (`scripts/smoke-pack.mjs`), which costs about 30 s.
- The shard spread follows runner speed: the planned loads are equal, and the measured load of each shard divided by its build time is 14.5 to 17.9 in run 46888764411. A new balance of the 8 shards gains little.
