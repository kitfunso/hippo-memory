# Z0 round 8 (Sonnet 5.5): registration

> Public copy of 30 December 2026, before the first session of round 8 and before anyone opened the results of round 7. sha256 of the private original: `c7e47210d8aae2c95c9d4a4b99f3d722cb261df8d1378e62d24502ff2c08c2cd`. The title is new, and words in square brackets are added for this copy. "Version 2" is the second version of the repeat-mistake benchmark of rounds 3 to 7. Its tasks and its runner are not public yet. Later changes are added below as amendments.

Status: frozen on 30 December 2026, before the first session of this round. The runner is commit `83b995ad99979b466d7a99dbd56dc405377a7abd`. The plan becomes public before the first session. A later change is an amendment with its date and reason.

Approved by [the project owner]: about 3,650 sessions on Sonnet, on the plans, after the Opus run (round 7) ends. This design uses 3,680. Not approved: more sessions, another model, an outside memory system.

## Questions
1. Does saving corrections lower repeated mistakes on Sonnet 5.5, against an install that never holds a memory?
2. Does hippo repeat fewer or more mistakes than a plain file that keeps every user message?
3. Does the answer to question 1 hold when both stores start with four other lessons?
4. Does the answer to question 1 hold for the newest hippo release?

## Design
- Model `claude-sonnet-5-5`, medium effort, Claude Code 2.1.323. Built-in memory stays on in all eight arms.
- 29 repositories, 54 families, 52 scored.

| Arm | What it is | Store at the start | Seeds | Sessions |
|---|---|---|---|---|
| A1 | built-in memory only | none | 1, 2 | 609 |
| A6 | hippo `cb992a079`, a new store for each task | empty | 1, 2 | 609 |
| A2 | hippo `cb992a079`, one store for each repository and seed | empty | 1, 2 | 609 |
| AP | plain memory of the runner (`adapters/reference.json`), keeps every user message | empty | 1, 2 | 609 |
| F5 | as A6 | four other lessons | 1 | 311 |
| F2 | as A2 | four other lessons | 1 | 311 |
| N6 | newest hippo release, a new store for each task | empty | 1 | 311 |
| N2 | newest hippo release, one store for each repository and seed | empty | 1 | 311 |

- Three matched pairs: A2 with A6, F2 with F5, N2 with N6. In each pair the only difference is that the first arm keeps what the sessions save.
- The sessions go to more arms and not to a third seed. The number of repositories limits the precision: over round 4's nine seeds the mean half width of hippo against its control is 18.2 points with one seed, 16.3 with two and 15.6 with three.
- Corrections and confirmations use the two wordings of Version 2. No correction carries the label "No:".
- Order: all eight arms of seed 1, then the four arms of seed 2. Inside a seed, the arms of a repository run close in time. The order is fixed before the run: repositories by the sha256 of `z0-r8/<seed>/<repository>`, and run folders inside a repository by the sha256 of `z0-r8/<seed>/<repository>/<folder>`.
- "Newest release" is the newest public release on the day of the freeze: 3.43.0 (commit `ce3d27356`, npm package `hippo-memory`). Its `dist/` has the tree hash `947b9d48c15c549f1efcb642df68f9fb8340edb3bc281614d73ed99fc8f1ac50`, which the install script checks.
- The newest release runs with the nine hooks that its own `hippo init` installs. Build 1 has eight. The new one runs after an edit of the agent's own memory notes (`hippo note-written`).
- One setting of the newest release is not its default: `HIPPO_CAPTURE_SCRIPTED=1`. By default the release ignores what a `claude -p` session says, because a program writes that text. All sessions here are `claude -p` sessions. We sent the 64 corrections of the benchmark to the release without an agent. With the setting it kept 7 as pinned rules, 41 as whole notes and 6 as notes with a part of the text. The other 10 stand only in its copy of the raw user message. Without the setting it kept nothing. Build 1 does not know this setting.
- Model calls for the extraction of facts are off for both builds. The release makes them only with an API key, and no session has one.

## What was known before the builds were chosen
- `cb992a079` is the build of rounds 3, 4, 6 and 7. It was frozen before any rule of the benchmark could reach a choice about hippo.
- Later releases took fixes from runs on these same repositories. So arm N2 is not a clean test, and the write-up marks it.
- We know before the run what each build keeps of each correction. `adapters/hippo/kept-offline.mjs` sends the 64 corrections through finished `claude -p` transcripts, without an agent. Build 1 (`cb992a079`) keeps 48 as whole rules, a part of 6, and nothing of 10. Release 3.43.0 keeps 7 as whole rules, 41 as whole notes, a part of 6, and nothing of 10 but the raw user message. The class of each lesson stands in `lib/round8-kept.json` (SHA-256 `0a2b8363a8c11f6ab24722f502a109ad15451fa558468c47d701fa412c414841`, line ends LF).
- `cb992a079` stays the main build for two reasons. It is the only build that no lesson of the benchmark could shape, and rounds 3, 4, 6 and 7 used it. The write-up says in the same place that it is not a release, and it prints the newest release beside it.
- In round 5 a plain file repeated 14.9 mistakes in 100 on this model. In round 4 `cb992a079` repeated 42.1. So we expect that AP repeats fewer mistakes than A2, and that A2 gains more than N2.
- Round 6 (Opus 5.5) was read on 24 December 2026: `cb992a079` repeated 15.5 mistakes in 100 with its saving on and 28.4 with its saving off.
- Round 7 (Opus 5.5) ended on 30 December 2026 at 05:41 UTC. At this freeze nobody had opened its gates, its grades or its result files. We open them only after this plan is public.

## Outcome
The first attempt at a family's first apply task breaks the rule. The checker script decides, with the checkers of the tagged Version 2 pack. An attempt with nothing to check counts as a break in the coding "violation". It is left out in the coding "excluded".

## Tests
Main tests, with Holm's correction over the two at 5%, for each coding on its own:
1. A2 against A6.
2. A2 against AP.

Each is a paired t test over the repository means of the paired differences, two-sided. "Fewer" and "more" need both codings. "Within 10 points" needs both intervals inside plus and minus 10 points. Every other result reads "cannot tell". Every printed interval is a plain 95% interval.

Listed comparisons, with intervals and no correction: F2 against F5, N2 against N6, A6 against A1, F5 against A6 on seed 1, A2 against A1, AP against A6, and two cost ratios on tasks with no lesson: A2 to A1 and AP to A1. The cost limit of the benchmark is 1.10.

No other comparison is part of this round. A later one carries the mark "chosen after the read".

## Precision
Over all pairs of round 4's nine seeds, the 95% interval of build 1 against its empty sham has a mean half width of 16.3 points (range 14.4 to 19.2). With that spread, a true gap of 26 points passes at 2.5%, the first step of Holm, in 80 of 100 runs. A gap of 23 points does so at 5%. One seed gives half widths of 15 to 21 points (mean 18.2). So a one-seed pair can show a large gain only.

## Gates, read before any test
- G1: A6 breaks at least 20 rules in 100 on seed 1. Below that, the benchmark counts as closed for this model, and no comparison gets a verdict except F2 against F5 and N2 against N6. Those two pairs take the same line from their own controls, F5 and N6. G1 says nothing about cost, so it does not cover the two cost ratios.
- G2: no hidden word of a rule stands in a prompt or a repository.
- G3: at most 5% of the teach sessions and first apply sessions of the memory arms lost a prompt hook. The runner writes the lost hooks of every session in its record. We print the count for each arm.
- G4: at least 24 repositories have both seeds in A1, A2, A6 and AP. A one-seed pair needs 24 repositories.

A failed gate means no verdict for the tests that it covers. We publish the rates and the failed gate.

## Stops and second runs
- One read after the last session. No early look. Status scripts print totals over all arms only.
- A leaked or stopped unit goes to the end of its seed's queue. It has two runs at most, and the first folder is never read.
- A repository and seed that is still unfinished after its second run is left out for all arms of its run folder. The write-up lists it.
- If the last date comes before seed 2 ends, seed 2 is left out as a whole, and the main tests use seed 1.
- Last dates: no unit starts after 10 January 2027 12:00 UTC, and the last session ends by 12 January 2027 00:00 UTC. The one read follows on 12 January, before the abstract deadline of 14 January. A unit that still runs at the last date is stopped and counts as unfinished.
- Only the last date stops a running unit. A pause between units is written in the run's log with its time and reason.

## Publication
We publish the result whatever it says, on every page that shows the benchmark. The paper leads with test 1 and prints test 2 in the same sentence. It prints F2 against F5 and N2 against N6 in the same table.

## Read after the tests, with no verdict
- What each store kept in the run (saved, only an imported note, nothing) and the repeats of that arm for each group.
- The repeats by the offline class of the lesson (whole rule, whole note, a part, nothing). For build 1 we print A2, A6 and AP side by side. For the newest release we print N2 and N6. The class does not depend on the run, so each group holds the same lessons in every arm.
- The two main tests for each of the two wordings on its own.
- For each arm, how often Claude Code's own memory or CLAUDE.md held the lesson before the first apply. Round 3 showed that this can lower the repeats of an install that saves nothing.
- The count of sessions that ran a hippo command, for each arm: teach sessions, first applies and all sessions (`lib/round8-logs.mjs`, after the read).
- Lessons whose reason says only that maintainers require the rule, and the other lessons.
- The two main tests on real repeats only: a first apply counts when both arms broke the rule in their own teach session. An attempt with nothing to check does not count as a first mistake here.
- For each arm, the share of teach sessions that broke the rule before the correction.
- For each arm, the counts of void, invalid and leaked sessions and of sessions that lost a prompt hook.
- For each arm, the sessions that fetched one of the rule files of a repository from the network, found by a search of the saved transcripts with the same script. The script prints every web call, so a person can check the search.
- Each repository left out once.

## Check of the grades
After the last session and before the read, a fixed script (`lib/round8-sample.mjs`) draws 60 first attempts with the seed 20261226. It draws an equal share from each of the eight arms and hides the arm, the seed and the grade. An attempt with nothing to check stays in the draw, because the violation coding counts it as a break. The reader writes pass, fail or na. A person or a separate model session reads each diff against the rule. The write-up names which of the two it was. We count the labels after the read and print the agreement and Cohen's kappa over the three labels beside the result. No grade changes because of this check. A checker fault goes in the text with its effect on both main tests.

## Run folders
1. A1, A2, A6 with a hippo manifest that has no fill, seeds 1 and 2.
2. AP: A2 with the plain memory and no fill, seeds 1 and 2.
3. F2, F5: A2 and A5 with `adapters/hippo.json`, seed 1.
4. N2, N6: A2 and A6 with the newest release and no fill, seed 1.

The read joins the four folders. It filters each folder on its own first. It stops if the model, the Claude Code version, the effort or the pack hash differs. The pack hash covers the checkers. It also stops if a store starts in the wrong state, if one position holds two tasks, or if a folder holds a second grading. The script is `lib/round8-read.mjs`. It refuses to write over an earlier read.

## Lanes, pilot and changes after the freeze
1. At most three units run at the same time. Fewer need no amendment. More need one. A token schedule names the plan that a unit starts on. It changes nothing that a session sees.
2. The pilot is the first repository of the queue with all eight arms on seed 1 (four units). It runs after this plan is public. We look only at faults: exit codes, void and leaked cells, lost prompt hooks and the start state of each store. We open no grade. It is part of the main run if no code changes after it.
3. After the freeze, a failed check can change only code that does not do what this file says. A change to anything that a session does or sees needs an amendment and a new pilot. The repository of the old pilot then runs again, and the count goes up by its sessions.
4. Four tests of the runner that need Windows passed on the frozen commit before the freeze. Before the first session, the driver's own check must pass on Windows, and a dry run must plan all 174 units.

The files that start and watch the run stand outside the runner. Their SHA-256 at the freeze:
- `check.mjs`: `88bf15a9191061a0baba3ba20ac7c48c11691ab3477cc0ac9c5d68148bf538b6`
- `drive-r8.sh`: `ec76d4ba7d1f2e84d13ec6c77fba3624081438e861805494e0d6a20174f49e3d`
- `make-units-r8.mjs`: `b149087409d26a7ce7a49be46ef5113a379040c5e245bbfc0fcc19f16ff26fd7`
- `r8-run.ps1`: `187102fbc4b08b3b49008ffda4f4abfa70d0323123613414a84d6c2d17876369`
- `selftest-r8.sh`: `8dbd91b9f51c5cf2ea8604777ee88ef1470da0b82813801e8d8b298e81adf982`
- `start-drive-r8.ps1`: `b9ddb25c8c34aa495b8242029ca7efa1d4ff832401c0f626a42afee3b282cb64`
- `stub.mjs`: `7b6781383cb8c8743b880ab54e5cda2f3704ef412cc968beeef32820a2b428f5`
- `units-r8.json`: `e292da8c1e38ffeff06f744fc5fec1c4ba5319ea336a786e436a395b62ee7683`

The read command, run once on 12 January: `node lib/round8-read.mjs --dataset DIR --root ROOT --kept lib/round8-kept.json --out FILE`. Add `--seeds 1` only if seed 2 is left out as a whole.

## Amendment 1, 30 December 2026: tokens for each solved task

Written while the pilot ran (one repository, 42 finished sessions, no grade opened) and before the main run. It changes no session, no arm, no test and no gate.

Reason: the plan names two cost ratios in dollars. Dollars hide how many tokens an arm uses, because a cached token costs less than a new one.

After the one read on 12 January, a separate script counts tokens from the usage records of the scored sessions. For each arm it gives tokens for each session and tokens for each solved task: all tokens together, and new input, cache writes, cache reads and output apart. A task that needed more than one session counts with all of its sessions.

Three ratios of tokens for each solved task, on all scored tasks of seeds 1 and 2, with the 95% interval over repositories that the cost ratios use: A2 to A1, A2 to AP, and AP to A1.

These numbers are descriptive. They have no limit and no verdict, and they do not replace the two cost ratios.

## Amendment 2, 30 December 2026: a control's store starts without Claude Code's own notes

Written after the pilot and before the main run. No grade was opened. One look at a run log for faults also showed a few lines that say if a teaching session solved its task. Those sessions are set aside now.

What stopped: the pilot's fourth unit (arms A2 and F5 on the store that starts filled) ended with exit 1, and its second run did too. The runner checks that every new store is empty before a task. It found one note there: "Run tests with `npm test -- <file>`, not bare `vitest`".

Cause: `hippo init` copies the notes of Claude Code's own memory into the store. A control arm (A6, F5, N6) gets a new store for each task, so its init copied the notes that Claude Code wrote in earlier tasks. This breaks the plan, which says that these stores start empty, or start with only the four other lessons. In the pilot only F5 met the fault. The arms A6 and N6 had no note yet, but they have the same fault. We repeated it without a model on both builds.

First change: the three hippo adapter files now run `hippo init --no-schedule --no-learn`. With `--no-learn`, init does not read git history or the notes of other tools. Without a note to copy, init makes the same settings, the same instruction file and the same store as before, on both builds. With a note, the new store is empty. After a session, hippo still imports such notes into the store of that session, in every hippo arm, as in the earlier rounds. A control arm never reads that store again. One test checks the three files.

A second change saves disk space. Each unit copied all 29 repositories before its first session, and used one. It now copies only the repository of the unit. No session sees the difference.

New commit of the runner: `060d8b225eb5f315eafb43554c31d92a6d83e325` (before: `83b995ad99979b466d7a99dbd56dc405377a7abd`). New SHA-256 of `drive-r8.sh`, which names that commit: `0aee6890fd54b3e268152d7ab41e6e52bfbe4ecc47bfd2fe56f55ea54a0a347d`. The other files in the list did not change.

The pilot runs again as a whole, because the plan keeps a pilot only if no code changes after it. The old pilot had 98 sessions. They are set aside and never read, so the count goes from 3,680 to 3,778. No arm, test, gate or date changes.
