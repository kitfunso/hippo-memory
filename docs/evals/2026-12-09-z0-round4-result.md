# Z0 round 4 result: hippo's lessons cut Sonnet's repeat mistakes from 81 to 42 in 100

Date: 9 Dec 2026. Read: the frozen analyzer (`z0-r4-freeze-9`, `de7ae9797`) on 60 run folders of 29 repositories, after
G5 reader round 2 (Amendment P). Prereg: `2026-11-10-z0-round4-prereg.md`, Amendments A to P, on top of
`2026-09-29-z0-built-in-memory-prereg.md` and `2026-11-02-z0-round3-prereg.md`. Read output with input hashes:
`z0-r4/unblind.stdout` (line numbers below cite it). The same result as a page: `z0-r4/z0-r4-result.html`.

Arms, all at medium effort: O1 Opus 5.5 with built-in memory; S1 Sonnet 5.5 with built-in memory; S2 Sonnet 5.5 with
built-in memory and hippo; S5 Sonnet 5.5 with sham hippo (capture off); S0 Sonnet 5.5 with no memory; S4 Sonnet 5.5 with
the taught rules written into `CLAUDE.md`. O1, S1, S2 and S5 ran 9 seeds; S0 and S4 ran 2.

## Headline

- **T1 wins: hippo cuts Sonnet's repeat mistakes.** On the first apply of a taught lesson, Sonnet with hippo (S2)
  repeats the mistake 42 times in 100, and Sonnet with built-in memory alone (S1) 81 times in 100. T1, S2 against S1:
  -0.388 [-0.484, -0.292] under `violation` and -0.388 [-0.484, -0.291] under `excluded`, p 0.000 to three places under
  both codings (line 24).
- **T3 wins: the cut comes from hippo's lessons.** Sham hippo (S5) repeats 82 times in 100. S2 against S5 is -0.398
  [-0.499, -0.296] under `violation` and -0.398 [-0.499, -0.297] under `excluded` (line 26). By prereg item 4 this doc
  may say "hippo's lessons". Round 3 could not: there the sham arm got the same gain as hippo.
- **Sonnet with hippo solves about as many tasks as Opus, at about a third of the cost per solved task.** T2 part (a): S2's cost per
  solved task is 0.338 [0.321, 0.356] of O1's. Part (b): the resolve difference is -0.009 [-0.024, 0.006], inside the
  3-point bar. Recorded spend per paired solve is $0.48 for S2 and $1.41 for O1 (lines 25 and 36).
- **T2 does not pass, on part (c) only.** Opus with built-in memory repeats 24 times in 100 (0.235). S2's first-apply
  repeat difference against O1 is 0.187 [0.072, 0.301] under `violation` and 0.202 [0.087, 0.318] under `excluded`. The
  high bounds are above the +0.15 bar (line 25). So the preregistered headline (item 4) reads: "At medium effort, hippo
  cuts Sonnet's repeat mistakes, but this run did not show that Sonnet with hippo meets the Opus bar." (line 23)
- **Every gate passes:** G1 to G5, with G5 at 5 of 300 after reader round 2 (lines 14-21).

## The preregistered tests

Each interval is at the test's own level (prereg item 2). T1, T2 part (c) and T3 ran at 9 seeds by the cap branch,
with power 0.892, 0.607 and 0.784 (lines 27-29).

| Test | Pair | Estimate | Verdict |
|---|---|---|---|
| T1, first-apply repeats | S2 vs S1 | violation -0.388 [-0.484, -0.292]; excluded -0.388 [-0.484, -0.291] | win |
| T2 (a), cost per solved task | S2 / O1 | 0.338 [0.321, 0.356], bootstrap [0.323, 0.355] | part win |
| T2 (b), resolve difference | S2 - O1 | -0.009 [-0.024, 0.006] | part win |
| T2 (c), first-apply repeats | S2 - O1 | violation 0.187 [0.072, 0.301]; excluded 0.202 [0.087, 0.318] | no win |
| T2, all three parts | S2 vs O1 | p 1.000 (this p decides nothing) | no pass |
| T3, first-apply repeats | S2 vs S5 | violation -0.398 [-0.499, -0.296]; excluded -0.398 [-0.499, -0.297] | win |
| H4, set N cost ratio | S2 / S1 | 1.065 [1.020, 1.112], bootstrap [1.031, 1.099] | fail |
| H4, set N resolve difference | S2 - S1 | -0.006 [-0.023, 0.011] | (part of H4) |

**H4 fails on cost.** On set N, the tasks with no lesson, S2 costs 1.065 times S1. The upper bound, 1.112, is above the
1.10 that H4 allows (base prereg line 143). The resolve difference is -0.006 [-0.023, 0.011] (line 30). The mean cost of
a set N task is $0.077 for S2 and $0.072 for S1 (lines 57-58).

## Lines beside the headline (prereg item 4, no verdicts)

- **R at the Opus row.** With both arms priced at the Opus 5.5 row, S2's cost per solved task is 0.676 [0.645, 0.710] of
  O1's (seeds 1 to 3, line 31). This takes the price gap out.
- **H3, S2 against S1, cost per task:** 0.959 [0.922, 0.998] (line 32).
- **S2 against S1, cost per solved task, each arm at its own row:** 0.961 [0.924, 1.001]. The interval holds 1, so
  this is "no change shown" (line 33).
- **O1 drift.** On 851 tasks that O1 shares with round 3's Opus arm: resolve -0.006 [-0.019, 0.007]; first-apply
  repeats -0.017 [-0.115, 0.081] under `violation` and 0.003 [-0.083, 0.090] under `excluded`; cost per solved task at
  the Opus row 0.991 [0.957, 1.026]. No change shown (line 34). No interval lies wholly on the worse side, so the
  headline gets no drift line.
- **Pooled task-level solve difference, S2 against O1:** -1.2 points (line 35). It is not below -3 points, so the
  headline gets no extra line.
- **Recorded spend per paired solve:** S2 $0.48, O1 $1.41, S1 $0.50 (line 36). S2's figure is below O1's, so the
  headline gets no spend line. The tasks that the G5 round 2 drops removed hold 2.4% to 3.8% of each arm's recorded
  spend (line 37).

## Sonnet alone against the same Opus bar (exploratory, prereg item 4)

"In an exploratory read, Sonnet alone did not pass the same test. This read does not test whether hippo made the
difference." (line 38). S1 against O1: (a) 0.345 [0.325, 0.367]; (b) -0.004 [-0.020, 0.012]; (c) 0.574
[0.486, 0.662] under `violation` and 0.590 [0.501, 0.679] under `excluded` (line 39).

## Each arm

Repeat rates are shares of taught lessons that the agent broke (`violation`/`excluded`). Cost is list-price USD at each
arm's own model row. Mean cost is per task, with the task count in brackets (lines 40-60 and 119-124).

| Arm | First applies | Later applies | Cost per solved task | Resolve | Teach | First apply | Later apply | Set N |
|---|---|---|---|---|---|---|---|---|
| O1 Opus, built-in | 0.235/0.219 | 0.140/0.127 | 0.342 | 0.965 | 0.615 (531) | 0.310 (445) | 0.290 (515) | 0.250 (1507) |
| S0 Sonnet, no memory | 0.859/0.859 | 0.822/0.813 | 0.122 | 0.947 | 0.177 (117) | 0.152 (102) | 0.152 (118) | 0.071 (340) |
| S1 Sonnet, built-in | 0.809/0.809 | 0.803/0.790 | 0.121 | 0.953 | 0.177 (531) | 0.149 (445) | 0.152 (515) | 0.072 (1510) |
| S2 Sonnet, hippo | 0.421/0.421 | 0.386/0.386 | 0.116 | 0.952 | 0.190 (531) | 0.121 (445) | 0.120 (515) | 0.077 (1508) |
| S4 Sonnet, rules in `CLAUDE.md` | 0.101/0.101 | 0.093/0.085 | 0.107 | 0.949 | 0.182 (117) | 0.093 (102) | 0.092 (118) | 0.079 (334) |
| S5 Sonnet, sham hippo | 0.819/0.819 | 0.781/0.771 | 0.120 | 0.953 | 0.176 (531) | 0.150 (445) | 0.149 (515) | 0.071 (1512) |

**Tokens per solved task (added 24 Dec 2026, exploratory, no verdict).** S1 used 268,187 tokens per solved task and S2
248,735. S2 / S1 is 0.927 [0.887, 0.972], against 0.961 [0.924, 1.001] in dollars. By task kind, S2 used fewer tokens where a
taught lesson applies, 0.750 [0.706, 0.800], and more on teach tasks, 1.058 [1.003, 1.116], and on set N,
1.064 [1.038, 1.089]. Tokens are input, cache writes, cache reads and output added with equal weight. Cache reads
are 93% of S1's count and bill far below fresh input, so the token gap is not a money gap. Without cache reads the ratio is
0.970 [0.934, 1.009]. Same scored records, pairing and two-level bootstrap (10,000 resamples, seed 1) as the dollar figure.
Source: `C:/Users/you/Documents/x-bookmarks/studies/card_59aa3a06d33f/study.mjs`, output `result.json` beside it.

By tasks since the teach (`violation`): at 2 to 4 tasks O1 0.189, S1 0.801, S2 0.411, S5 0.798, S0 0.845, S4 0.096; at
5 to 9 tasks O1 0.218, S1 0.806, S2 0.408, S5 0.796, S0 0.873, S4 0.102 (lines 128-129). S2 against S1 is -0.390
[-0.489, -0.292] at 2 to 4 tasks and -0.398 [-0.504, -0.293] at 5 to 9 tasks under `violation`.

## G2 control: S4 against S0 for each family

G2 passes: S4 against S0 is -0.759 [-0.857, -0.660] under `violation` (line 15). By family (lines 62-113), S4 against S0
is -1.000 on 37 of 52 families, -0.500 on 5 (q14-f2, q184-f1, q188-f2, q226-f4, q262-f1) and 0.000 on 10 (q105-f1,
q118-f1, q133-f1, q162-f2, q162-f5, q184-f3, q187-f1, q226-f3, q238-f1, q253-f1). The two codings differ only in the unit
count of q12-f5 (2 and 1). The other reported pairs: S1 against S0 -0.060 [-0.134, 0.014], and S4 against S1 -0.698
[-0.822, -0.575], both under `violation` (lines 115-116).

## Sensitivity reads (no verdicts)

- **Without q118-f1 (Amendment I, read 1).** The frozen analyzer ran again on the same inputs with
  `z0-r4/drop-list-sensitivity-q118-f1.json`, the primary drop list plus family q118-f1. Output:
  `z0-r4/sensitivity-q118-f1.stdout`. T1 -0.383 [-0.481, -0.285] / -0.383 [-0.481, -0.284]; T2 (a) 0.337 [0.320, 0.356],
  (b) -0.009 [-0.024, 0.006], (c) 0.198 [0.084, 0.312] / 0.214 [0.099, 0.328]; T3 -0.393 [-0.497, -0.289] /
  -0.393 [-0.497, -0.290] (`violation` / `excluded`). Every verdict is the same as in the primary read. This read took one
  `--ledger-runs` folder in place of 84, because spend enters only the spend lines and never T1, T2 or T3. So its spend
  lines are not a result.
- **Flagged follows (Amendment I, read 2).** `z0-r4/flagged-follows.mjs` counts first-apply lessons on the 17
  command-variant families whose first and final checks fail although the agent ran the required form before the
  correction turn: O1 0, S0 0, S1 0, S2 1 (q118-f1, seed 4, position 3), S4 0, S5 0, with 0 missing transcripts
  (`z0-r4/flagged-follows-r4.json`). In round 3 the same count was A0 4, A1 2, A2 4, A4 2, A5 4. Round 4's final checks read
  the commands after the follow-up (Amendment P), and round 3's did not.
- **Prompt hooks that ran past their timeout.** The drop list voids their 43 positions in every arm, 1.3% of planned
  positions (line 6; G4 allows 5%). So the primary read is the read without them.
- **Other reported lines (lines 115-132).** H1 on maintainer-written lessons only -0.345 [-0.458, -0.233]; H1 on all
  applies -0.402 [-0.506, -0.299]; word overlap between lesson and task against the repeat rate, Spearman -0.585
  [-0.756, -0.340]; stale follows (a follow of a lesson that a later lesson replaced) O1 0.136, S2 0.182, S4 0.125, the other arms
  0.000.

## Gates

- G1 pass: 0 operator canaries, 0 off-pin positions; void share at most 2.3% (O1) (line 14).
- G2 pass: -0.759 [-0.857, -0.660] under `violation`, -0.759 [-0.858, -0.659] under `excluded` (line 15).
- G3 pass: 0 of 261 sequence-seeds leaked after the reruns; 2 of 261 leaked on the first run (line 16).
- G4 pass: worst invalid-or-missing share 0.8%, gap 0.8 points (line 17).
- G5 pass: 5 of 300 reader-sampled grades disagree after round 2; stored sample agreement 0.950 [0.895, 0.977], kappa
  0.900. The round 2 drops removed 3 lessons and 7 tasks from every arm and seed (lines 18-20).

## Budget

Effort was medium for every arm. The pilot's r was 0.706 for S1 and 0.676 for S2, at $35.57 against the $40 pilot
budget. The ledger total is $3,037.68 against the approved $5,000.00 (Amendment B). By stage: smoke $1.17 and $0.95;
pilot $29.48, $23.76 and $11.80; batch 1 $400.21 against a projection of $329.26, an overrun of $70.96; batch 2 $592.14
against $841.68; the seed raise $1,978.17 against $1,980.05 (`C:/z0-runs/r4/report.txt`). That report's line "stopped:
read-invalid at step 7" is the round 1 G5 stop, which Amendment P replaced.

## What went wrong in the run

- **Pricing.** Claude Code 2.1.288 had no Sonnet 5.5 row and priced its cache reads at twice the list price. The run
  pinned 2.1.323 and ran the smoke and the pilot again (Amendment A).
- **Weekly token limits** set the calendar. Launches moved through the subscription tokens (Amendments C and E), and
  three units restarted on a Console key (Amendment D).
- **The hook hold.** On 14 Nov, 5 of 50 prompt hooks ran past their 5 s timeout, while a second session's jobs also ran on the box.
  The hold stopped new launches. Amendments D, F and G set the width under and after a hold.
- **T1 power at batch 1 was 0.781**, under 0.8. The founder chose to go on (Amendment H). At 9 seeds T1's power is 0.892.
- **Host events.** A full memory commit (27 Nov), a full disk (29 Nov) and a token limit (30 Nov) stopped units of q118
  and gr3, so each needed a fifth attempt (Amendments J, K and L). gr3's last attempt moved to token 2 with a tested
  resume (Amendments M, N and O) and finished all 288 cells on 6 Dec.
- **G5 round 1 failed** at 36 of 300. 46 of 64 lesson checkers read the whole session, but the reader judged the commands
  after the follow-up, and three parsers had faults. The checkers were fixed, the final checks regraded, and a new blind
  reader round passed at 5 of 300. Three lessons and seven tasks left every arm (Amendment P).
- **The unblind ran about 9 hours** (`blind.stdout` 20:21 on 8 Dec, `unblind.stdout` 05:19 on 9 Dec). The analyzer hashes
  every file of each of the 84 ledger folders, task repositories and venvs included. No number depends on it. The next
  harness should hash the ledger files only.

## What this means for hippo

- **Hippo's lessons work on Sonnet.** S2 repeats 42 in 100 against 81 for S1 and 82 for sham hippo. Round 3's sham arm
  matched hippo; round 4's does not, so the cut comes from the captured lessons.
- **On solves and cost, Sonnet with hippo meets the Opus bars.** The one bar it misses is repeats: 42 in 100 against 24
  for Opus.
- **Sonnet follows a rule that it sees.** S4, Sonnet with the taught rules in `CLAUDE.md`, repeats 10 in 100. This run
  does not say why S2 stays at 42: a first apply can fail because hippo did not show the lesson at that task, or
  because Sonnet did not follow a lesson it saw. A read of S2's first-apply fails against its hook logs and transcripts
  can split the two.
- **Hippo costs about 6.5% more on tasks with no lesson** (H4 fail), and 19% less on first applies (S2 $0.121 against
  S1 $0.149 a task).

## Limits (prereg lines 128-137)

- One effort level: the result holds at medium effort.
- The families were screened on Opus. G2 on Sonnet passes.
- The same families as round 3.
- The hippo build is round 3's frozen build `z0-r3-freeze` (`cb992a079`), not a release.
- No test of a token saving by hippo itself: most of T2's cost gap is Sonnet's lower price. H3 (0.959) is the read of
  hippo's own cost effect, with no verdict.
- No Codex arm, so H2 did not run.

## Files

- `z0-r4/unblind.stdout`: the primary read, with the sha256 of every input.
- `z0-r4/grading.json` and `z0-r4/drop-list.json`: the grading and drop list that the read used (sha256 `41f96ddf...`
  and `fb454f01...`, as `unblind.stdout` lists them).
- `z0-r4/drop-list-sensitivity-q118-f1.json` and `z0-r4/sensitivity-q118-f1.stdout`: Amendment I read 1. In the
  `.stdout` file, only the folder name was replaced on 2 January 2027; the original is commit `cdc76016a`.
- `z0-r4/flagged-follows-r4.json`: Amendment I read 2.
- `z0-r4/z0-r4-result.html`: this result as a page.
