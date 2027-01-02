# Hippo reads the failed checks of the user's own branch

Date: 2027-01-02
Status: proposed
Links: `src/surface/cli/failed-checks.ts`; `src/domain/learn/failed-checks.ts`; `src/infra/gh-runner.ts`; `docs/ARCHITECTURE.md` "Failed checks"

## Context

A check fails on GitHub after the chat has ended. Neither the agent nor hippo sees it, so the next task in that code can make the same mistake.

## Constraints and evidence

- In a study with 40 made-up lessons, 13 later tasks were done wrong with the plain text of the check saved, and 13 with a note that a model wrote from it. So no model writes here.
- With the notes that this code saves, 12 of the 40 were done wrong. The CLAUDE.md of each project held no rule, so the gain beside a file with rules is not known.
- A person must not wait for the network at a chat start.
- A CI log is text that other people can shape.

## Decision

- One switch, `failedChecks.enabled`, off by default.
- Only `hippo learn --git` reads, and so the daily run. It uses the user's own `gh`; hippo holds no key.
- The text of the log is saved as it is, masked and cut. No model reads or writes it.
- A run counts when its commit is in the local history and it came from this repository or from one of the user's git remotes. The list comes from `gh api`, because `gh run list` does not name the repository of a run.
- One memory for each run, and one for each workflow on one commit.

## Alternatives considered

- Let a model write the lesson. It cost a call and did no better.
- A new table for the runs read. One small file holds them.
- A store method for them. It changes the store port that every adapter must honour.
- Read at chat start. It makes a person wait.
- Tell a fork by HEAD's first-parent line. A stranger can open a pull request from a commit that is already on that line.

## Consequences

- The limits are in the README under "Learn from failed checks".
- A team store reads no checks.

## Reconsider when

- `gh run list` gives the head repository of a run. Then the API call is not needed.
