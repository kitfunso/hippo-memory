# PR CI keeps the full test suite; test selection is parked

Date: 2026-12-02
Status: accepted
Links: `.github/workflows/ci.yml` (`test`, `coverage`, `ci-ok`); `scripts/ci/ci-gate.mjs`; PR #1398 (8 shards and the `ci-ok` gate); PR #1399 (the gate of the base branch)

## Context

PR runs took a median of 366 s over 20 green runs before PR #1398. With 8 shards, the PR runs since that merge take a median of 252 s. The next idea was test selection: a nightly run records the files each test reads, and a PR runs only the tests that read the files it changes. A replay against a read map of `master` 9217e5b03 (26 Nov 19:52 UTC), over the 56 merged PRs created after that map, found that 19 PRs need under 5% of test time and 37 need 85% or more. That is 37% of test time saved, and it is an upper bound.

## Decision

D1. Every PR into `master` runs the full suite before it can merge.
- A selected run cannot fail on a test it skips. Without a merge queue, that failure shows only on the `master` push after the merge.
- GitHub refuses a merge queue for this repository: a disabled ruleset with a `merge_queue` rule returns HTTP 422 `Invalid rule 'merge_queue'`, while the same ruleset with a `deletion` rule is accepted. The repository belongs to a personal account.
- The coverage thresholds in `vitest.config.ts` hold for the whole suite, so a selected run cannot keep the coverage gate.
- Rejected: selection with the `master` push as the only backstop. It moves misses onto `master` after the merge.

D2. Test selection opens again when the repository can use a merge queue, for example after a move to an organization. The merge queue then runs the full suite on the merge candidate, and the PR run can select.
- A new plan must map snapshot files to their tests, read `file:` URL strings and worker threads in the recorder, match recursive directory reads, list every input of the Vitest setup as a run-all file, and define the coverage, timing and empty-shard checks for a selected run.

D3. The next PR speed work targets the checks job and the coverage path.
- In three 8-shard runs, the last shard ends at 195 to 200 s, coverage at 224 to 235 s, and checks at 226 to 248 s.
- `npm run smoke:pack` builds again after the checks job has built (`scripts/smoke-pack.mjs`), which costs about 30 s.
- The shard spread follows runner speed: the planned loads are equal, and the measured load of each shard divided by its build time is 14.5 to 17.9 in run 46888764411. A new shard split gains little.
