# Static checks run before a push; harness lanes run on master

Date: 2026-12-14
Status: accepted
Links: `scripts/git-hooks/pre-push`; `scripts/ci/pre-push.mjs`; `scripts/ci/check-timings.mjs`; `.github/workflows/token-eval.yml`; `.github/workflows/token-eval-hooks-windows.yml`; `docs/release-policy.md`; PR #1517

## Context

On 14 Dec a review of the CI history (Claude, Neon and Fable, two rounds) compared eleven ways to cut the time a PR waits on CI: CI once a day, no PR CI, a pre-push hook, a warn-only timings check, auto-merge, strict mode off, Token eval off PRs, the security scan on master only, coverage off PRs, a full local gate, and a self-hosted runner.

Most red PR runs were static checks (format, lint ratchets, the test type check, the declaration check): about 3.5 red cycles a day at about 18 minutes each. The `checks` job stops at its first failing step, so one push can need several rounds.

## Decision

D1. A pre-push hook runs the `ci.yml` `checks` job before a push.
- The hook reads the steps from `ci.yml`, so the list has one home and the CI page does not change.
- It also runs `build:dist`, `typecheck:tests` and `check:dts`, six at a time, and reports every failure, where CI stops at the first.
- Measured at the PR head on Windows with 24 cpus, six at a time: 26 checks in 33 to 36 s by hand, and 38 to 45 s inside a real push.
- It leaves to CI the network audit and any step that means something else off CI, and it fails open on its own errors.
- Cost and gain: about 45 s for each of about 44 pushes a day is 33 minutes, against about 63 minutes of red static cycles a day.
- Rejected: a full local gate (the suite takes minutes) and CI once a day (a broken master stays broken for a day).

D2. `check-timings.mjs` warns about a stale `tests/timings.json` and exits 0. The release PR refreshes the file from the newest green master run (`docs/release-policy.md`).
- A bot PR cannot refresh it: with no PAT secret, a bot PR does not run CI.

D3. Token eval and the Windows hooks lane run on a master push, not on a PR.
- None of Token eval's 7 PR failures in the window was a token result; 5 were build breaks that CI also reports.

D4. After review ends, a session arms the merge with `gh pr merge <n> --auto --squash --match-head-commit <sha>` (`AGENTS.md`).

## When to look again

- The hook takes more than 80 s, or it gives a false red on a clean tree.
- Shard times drift apart between releases.
