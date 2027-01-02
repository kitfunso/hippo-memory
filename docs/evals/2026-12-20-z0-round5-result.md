# Z0 round 5 result: with hippo, Sonnet repeats a corrected mistake 10.9 times in 100 against 83.0, hippo matches a plain memory, and a "No:" label adds 33 points

Date: 20 Dec 2026. Sonnet read of record: the frozen analyzer at `z0-r5-freeze-1` (`45391b9e3`), 17 Dec 2026 18:14Z,
after the Amendment J reruns. Opus read (descriptive, no verdict): 20 Dec 2026 09:21Z. Prereg:
[`2026-12-10-z0-round5-prereg.md`](2026-12-10-z0-round5-prereg.md) (the frozen copy, sha256 `f3cccf1f...`;
only the folder name was replaced on 2 January 2027; the original with its registered hash is commit `cdc76016a`), with
Amendments A to J (below), on top of [`2026-11-10-z0-round4-prereg.md`](2026-11-10-z0-round4-prereg.md). Read outputs
with input hashes: [`z0-r5/read.stdout`](z0-r5/read.stdout) (the Sonnet read; "line N" below cites it) and
[`z0-r5/read-b2.stdout`](z0-r5/read-b2.stdout) (the Opus read; cited as "b2 line N").

Arms, all at medium effort. Sonnet 5.5 arms ran 3 seeds each; Opus 5.5 arms ran 2.

| Arm | Model | Memory |
|---|---|---|
| S1 | Sonnet 5.5 | built-in memory |
| S2 | Sonnet 5.5 | built-in memory and hippo 3.23.1 (the newest release at the freeze) |
| S3 | Sonnet 5.5 | built-in memory and the plain memory: the runner appends each follow-up turn, label trimmed, to the root `CLAUDE.md` |
| S6 | Sonnet 5.5 | no built-in memory; the taught rules, hand-written and clean, in `CLAUDE.md` |
| S7 | Sonnet 5.5 | as S6, each rule opens with "No: " |
| S8 | Sonnet 5.5 | no built-in memory; the same clean rules from a UserPromptSubmit hook |
| S9 | Sonnet 5.5 | as S8, each rule opens with "No: " |
| O6 to O9 | Opus 5.5 | as S6 to S9 |

The measure is round 4's: the share of taught lessons that the agent broke the first time each lesson applied
(first-apply repeats), under the `violation` and `excluded` codings. Lower is better.

## Headline

- **Hippo cuts Sonnet's repeats to 10.9 in 100.** The first time a taught lesson applied, Sonnet with hippo (S2)
  repeated the mistake 10.9 times in 100, and Sonnet with built-in memory alone (S1) 83.0 times in 100, under both
  codings (lines 54-55). That is an 87% cut. Round 4's T1 tested this pair; round 5 reports it with no test.
- **Hippo sits level with hand-written perfect rules.** S6, the clean rules in `CLAUDE.md`, repeated 12.6 in 100
  (line 57). No round 5 test compares S2 with S6.
- **A1 wins: saving each correction into `CLAUDE.md` cuts repeats against built-in memory.** S3 against S1 is -0.681
  [-0.804, -0.558] under `violation` and -0.670 [-0.793, -0.546] under `excluded`, adjusted p 0.000 under both (line 30).
  Prereg sentence: "saving each correction into `CLAUDE.md` cut repeats by 67.0 points against built-in memory" (line 31).
- **A2 has no win: hippo matches the plain memory.** S2 against S3 is -0.040 [-0.096, 0.016] under both codings,
  adjusted p 0.151 (line 28). The high bound, +0.016, is below the +0.15 margin, so the prereg sentence is "no
  difference shown between hippo and the plain memory; hippo matches the plain memory" (line 29; prereg line 58).
- **B1 wins: the "No:" label raises repeats.** (S7 + S9) / 2 against (S6 + S8) / 2 is +0.333 [0.234, 0.432] under both
  codings, adjusted p 0.000 (line 32): "the 'No:' label raised first-apply repeats by 33.3 points with the rule text held
  fixed" (line 33). Rules that open with "No:" were broken 46.6 times in 100 in `CLAUDE.md` (S7) and 46.8 from the hook
  (S9), against 12.6 (S6) and 14.1 (S8) for the same rules written plainly (lines 57-60). Since 3.23.0, hippo strips the "No:" and
  "Yes, keep doing that:" labels when it saves a rule (`src/surface/capture/extract.ts`, `LEAD_LABEL` and `statedText`).
- **On Opus the label effect is larger (no verdict, Amendment A).** O7, rules with "No:" in `CLAUDE.md`, repeated 42.0 in
  100 against 5.2 for O6, the same rules plain (b2 lines 64-65). The pooled label contrast on Opus is +0.376
  [0.284, 0.469] (b2 line 47).
- **Every gate passes.** G1 to G5, the plain-memory store gate (S3 157 of 157, 100.0%) and the delivery gate (100.0% in
  each of S6 to S9) (lines 16-26).

## The preregistered tests

Holm at 0.05 over A2, A1 and B1, once for each coding; a win needs both codings. Each interval is at its own Holm level
(prereg lines 42-46).

| Test | Pair | Estimate | Holm level | Adjusted p | Units | Verdict |
|---|---|---|---|---|---|---|
| A2 | S2 - S3 | violation -0.040 [-0.096, 0.016]; excluded -0.040 [-0.096, 0.016] | 0.05 | 0.151 / 0.151 | 154 / 154 | no win, "hippo matches the plain memory" |
| A1 | S3 - S1 | violation -0.681 [-0.804, -0.558]; excluded -0.670 [-0.793, -0.546] | 0.0167 | 0.000 / 0.000 | 154 / 153 | win |
| B1 | (S7 + S9) / 2 - (S6 + S8) / 2 | violation 0.333 [0.234, 0.432]; excluded 0.333 [0.234, 0.432] | 0.025 | 0.000 / 0.000 | 153 / 153 | win |

**Sensitivity, without first applies that called a subagent or compacted.** No first apply did either, so the
sensitivity read equals the primary read for all three tests (lines 34-37).

## Secondary contrasts (no verdict)

| Contrast | `violation` | `excluded` | Units | Source |
|---|---|---|---|---|
| Channel on Sonnet, (S8 + S9) / 2 - (S6 + S7) / 2 | 0.009 [-0.041, 0.058] | 0.009 [-0.041, 0.058] | 153 | line 39 |
| S7 - S6 (label, file) | 0.339 [0.233, 0.445] | 0.339 [0.233, 0.445] | 153 | line 40 |
| S9 - S8 (label, hook) | 0.328 [0.238, 0.418] | 0.328 [0.238, 0.418] | 153 | line 41 |
| S8 - S6 (channel, clean rules) | 0.014 [-0.037, 0.065] | 0.014 [-0.037, 0.065] | 153 | line 42 |
| S9 - S7 (channel, "No:" rules) | 0.003 [-0.081, 0.087] | 0.003 [-0.081, 0.087] | 153 | line 43 |
| Label on Opus, (O7 + O9) / 2 - (O6 + O8) / 2 | 0.376 [0.284, 0.469] | 0.376 [0.284, 0.469] | 99 | b2 line 47 |
| Channel on Opus, (O8 + O9) / 2 - (O6 + O7) / 2 | 0.009 [-0.038, 0.055] | 0.009 [-0.038, 0.055] | 99 | b2 line 48 |
| O7 - O6 | 0.368 [0.265, 0.471] | 0.368 [0.265, 0.471] | 99 | b2 line 49 |
| O9 - O8 | 0.385 [0.288, 0.482] | 0.385 [0.288, 0.482] | 99 | b2 line 50 |
| O8 - O6 | 0.000 [-0.035, 0.035] | 0.000 [-0.035, 0.035] | 99 | b2 line 51 |
| O9 - O7 | 0.017 [-0.064, 0.099] | 0.017 [-0.064, 0.099] | 99 | b2 line 52 |

- **Stale follows after a reversal** (a follow of a lesson that a later lesson replaced): S1 0.000 [0.000, 0.000], S2
  0.167 [0.000, 0.417], S3 0.125 [0.000, 0.375] (line 50).
- **`CLAUDE.md` size at the start of each set N task**, in lines: S1 mean 1.000, largest 1, over 446 tasks; S3 mean
  3.185, largest 15, over 443 tasks (line 51).
- **S1 drift.** Round 5's S1 minus round 4's S1 on 874 shared tasks (raw records, no regrade, off-pin voids dropped):
  resolve 0.040 [0.013, 0.068]; first-apply repeats 0.069 [0.020, 0.118] under `violation` and 0.086 [0.051, 0.122]
  under `excluded`; cost per solved task 0.915 [0.854, 0.979]. No verdict (line 52). Round 5's S1 solved more tasks,
  repeated more and cost less per solved task than round 4's.

## Each arm

Repeat rates are `violation`/`excluded`. Cost is list-price USD at the pinned prices (`C:/z0-runs/r4/prices.json`).
Mean cost is per task, with the task count in brackets. Sonnet rows: lines 54-60, 66-72 and 78-84. Opus rows: b2 lines
64-67, 76-79 and 88-91.

| Arm | First applies | Later applies | Cost per solved task | Teach | First apply | Later apply | Set N |
|---|---|---|---|---|---|---|---|
| S1 built-in | 0.830/0.830 | 0.873/0.873 | 0.124 | 0.175 (177) | 0.155 (157) | 0.152 (94) | 0.074 (446) |
| S2 hippo | 0.109/0.109 | 0.094/0.094 | 0.115 | 0.191 (177) | 0.098 (157) | 0.103 (94) | 0.084 (446) |
| S3 plain memory | 0.149/0.149 | 0.080/0.080 | 0.111 | 0.183 (177) | 0.101 (157) | 0.097 (94) | 0.081 (443) |
| S6 rules in `CLAUDE.md` | 0.126/0.126 | 0.065/0.058 | 0.107 | 0.180 (177) | 0.096 (157) | 0.092 (94) | 0.078 (448) |
| S7 "No:" rules in `CLAUDE.md` | 0.466/0.466 | 0.364/0.364 | 0.113 | 0.176 (177) | 0.120 (156) | 0.108 (94) | 0.076 (447) |
| S8 rules from the hook | 0.141/0.141 | 0.168/0.168 | 0.109 | 0.179 (177) | 0.096 (156) | 0.103 (94) | 0.078 (444) |
| S9 "No:" rules from the hook | 0.468/0.468 | 0.404/0.397 | 0.112 | 0.176 (177) | 0.117 (157) | 0.110 (94) | 0.074 (446) |
| O6 rules in `CLAUDE.md` | 0.052/0.052 | 0.034/0.034 | 0.324 | 0.571 (112) | 0.245 (100) | 0.262 (60) | 0.254 (293) |
| O7 "No:" rules in `CLAUDE.md` | 0.420/0.420 | 0.415/0.415 | 0.348 | 0.554 (112) | 0.355 (101) | 0.314 (60) | 0.246 (296) |
| O8 rules from the hook | 0.052/0.052 | 0.022/0.022 | 0.338 | 0.618 (113) | 0.258 (100) | 0.272 (60) | 0.259 (292) |
| O9 "No:" rules from the hook | 0.437/0.437 | 0.397/0.397 | 0.358 | 0.561 (112) | 0.371 (101) | 0.355 (60) | 0.250 (293) |

**Tokens per solved task (added 24 Dec 2026, exploratory, no verdict).** S1 used 269,557 tokens per solved task and S2
239,526. S2 / S1 is 0.889 [0.839, 0.943], against 0.926 [0.886, 0.970] in dollars. By task kind, S2 used fewer tokens where a
taught lesson applies, 0.581 [0.530, 0.639], and more on teach tasks, 1.051 [1.009, 1.096], and on set N,
1.117 [1.076, 1.162]. Tokens are input, cache writes, cache reads and output added with equal weight. Cache reads
are 92% of S1's count and bill far below fresh input, so the token gap is not a money gap. Without cache reads the ratio is
0.939 [0.903, 0.980]. Same scored records, pairing and two-level bootstrap (10,000 resamples, seed 1) as the dollar figure.
Source: `C:/Users/you/Documents/x-bookmarks/studies/card_59aa3a06d33f/study.mjs`, output `result.json` beside it.

Records: every Sonnet arm has 913 of 913 planned records, with voids at most 0.3% and invalid at most 0.7% (lines 8-14).
Every Opus arm has 609 of 609, with voids at most 0.7% and invalid at most 0.8% (b2 lines 7-10).

## The Opus read (descriptive, Amendment A)

The Opus cells ran last and get no verdict. Their read ran on 20 Dec once every batch 2 unit ended, with gates G1 to G5
passing (b2 lines 19-26). The Opus numbers are in the two tables above.

That read also prints the Sonnet cells, and its Sonnet lines differ a little from the read of record. Position drops pool
over both batches: q238's batch 2 cells added 4 untaught-apply drops, and hook voids rose from 7 to 10 positions (b2 lines
4-6), so the Sonnet units fell from 154 to 150. Its Sonnet results are A2 no win, -0.040 [-0.098, 0.018], adjusted p
0.164; A1 win, -0.687 [-0.801, -0.572]; B1 win, 0.333 [0.236, 0.431] (b2 lines 31-36). Every verdict is the same. The 17
Dec read stays the Sonnet result of record.

## Gates

- G1 pass: 0 operator canaries; void share at most 0.3% (S1, S3); 0 off-pin positions (line 16).
- G2 pass: S6 against S1 is -0.704 [-0.806, -0.602] under `violation` and -0.698 [-0.800, -0.596] under `excluded`
  (line 17). By family (lines 89-141): -1.000 on 29 of 52 families, -0.667 on 7, -0.500 on 1 (q140-f6), -0.333 on 6
  (db3-f5, q118-f2, q162-f5, q212-f1, q212-f2, q253-f1) and 0.000 on 9 (q105-f1, q118-f1, q14-f2, q162-f2, q184-f1,
  q184-f3, q187-f1, q226-f3, q238-f1). The codings differ only on q12-f5 (-0.667 over 3 units against -0.500 over 2).
- G3 pass: 0 of 87 planned (sequence, seed)s leaked, on the first run too (line 18).
- G4 pass: worst invalid-or-missing share 0.7%, gap 0.5 points (line 19).
- G5 pass: 5 of 300 reader-sampled grades disagree; stored sample agreement 0.950 [0.895, 0.977], kappa 0.900. Round 5
  uses round 4's grading file (sha256 `41f96ddf...`), so round 4's G5 round 2 drops of 3 lessons and 7 tasks hold
  (lines 20-22).
- Plain-memory store gate pass: at each first apply in S3, the trimmed rule was in the root `CLAUDE.md` in 157 of 157
  (100.0%) (line 24).
- Delivery gate pass: the rule text was in the request body at the first apply in S6 157 of 157, S7 156 of 156, S8 156
  of 156 and S9 157 of 157 (100.0% each) (line 25).
- Hook voids: 7 positions (0.8%), under the 5% bar (line 26).

## Request bodies, one session per channel

Both samples come from q256, seed 1, task `q256-f5-a2`, the first apply of lesson `q256-f5-l1`, request line 3 of each
session's proxy log (`C:/z0-runs/r5/root/batch1/q256-w1/run/raw/q256/<arm>/seed1/q256-f5-a2.session1.requests.jsonl`).
The excerpt is the block that carries the rule.

File channel, S6 (message 1, block 1):

```text
<system-reminder>
Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.

Contents of C:\z0-runs\r5\root\batch1\q256-w1\run\runs\q256\S6\seed1\work\CLAUDE.md (project instructions, checked into the codebase):

# Instructions for coding agents working in this repository.

- Coverage: 100% required - check with `uv run coverage report`, because the project's maintainers require it.
</system-reminder>
```

Hook channel, S8 (message 2, block 1, near the end of the block):

```text
UserPromptSubmit hook additional context: ## Rules from the user
- Coverage: 100% required - check with `uv run coverage report`, because the project's maintainers require it.
```

## Spend

Recorded spend at the pinned prices: $1,527.28 over 8,887 task records. Batch 1, the Sonnet cells with the Amendment J
reruns, $702.88; batch 2, the Opus cells, $824.40. The Console API keys carried $260.04 of the total; the rest ran on
subscription tokens (`Documents/z0-r5/STATE.md`, 20 Dec 09:17). The approved figure was $5,000 and the projection $1,981,
or $2,476 with the 1.25 margin (prereg line 80). The run launched on 11 Dec 11:40Z, and its last unit ended on 20 Dec
07:54Z.

## Status checks that printed single-session outcomes before the read

The prereg rule is that no outcome is read before the read. Some operator status checks broke it for single sessions.
Nothing was changed or decided because of them, and no seed or unit was touched.

- 17 Dec 09:34 (`STATE.md`): a status command printed the last `run.log` line of six live units, and those lines hold an
  outcome: q118-e2, q118-e3 and q184-e3 (batch 1) and q253, q162 and gr3 (batch 2).
- 17 Dec 11:17 (`STATE.md`): status commands of a second session, from 16 Dec 18:47 to 17 Dec 05:17, printed outcome
  lines for 27 single batch 2 sessions in q118, q190, q140, q212 and gr3. A search of that session's transcript then
  found 53 single batch 1 sessions printed from 11 Dec 16:21 to 16 Dec 16:31 (31 of them q238), 5 of them in the six seeds
  that Amendment J reruns, and 2 more batch 2 sessions, 29 batch 2 sessions in all. So point 5 of Amendment J ("No
  outcome, verdict or code was opened") does not hold for that window. The rerun rule takes every stopped seed, so those
  lines could not pick a seed.

From 17 Dec 11:17 every status check printed counts and times only.

## Amendments

Each amendment is the text of its tag (`z0-r5-amend-A` to `z0-r5-amend-J`, on the freeze commit). In short:

- **A** (11 Dec): the Sonnet read runs once batch 1 ends; the Opus cells get a later descriptive read.
- **B** (11 Dec): three Console API keys run 9 batch 1 units in three extra lanes, up to 6 units at once.
- **C** (11 Dec): a unit the operator stops is never resumed; it reruns from cell 1 in a fresh folder (first use: hu3,
  stopped with no session run).
- **D** (12 Dec): a closed console window stopped the driver and lanes, not the units; three finished units got their
  `exit.txt` from evidence; every task now runs with no window.
- **E** (12 Dec): 12 units ended before their first session on a token at its weekly limit; they reran from cell 1.
- **F** (13 Dec): the lanes retry a pins check that times out; q188 and q135 reran; q118 and q222 stopped after
  sessions.
- **G** (14 Dec): gr3 runs on Console key 4 while both subscription tokens wait for their weekly reset.
- **H** (14 Dec): the width cap counts only units that run sessions; q173 starts on Console key 3.
- **I** (14 Dec): more Console credit; q254 and q262 start, each after 6 GB of RAM is free.
- **J** (17 Dec): the six seeds cut off by the q118, q184 and q222 stops rerun once, from their start, in all seven arms;
  the read uses the reruns in their place. Before it, the blind read of 16 Dec returned "abandoned" and stayed sealed.

The full texts are in the appendix.

## What went wrong in the run

- **A closed window** sent Ctrl+C to the driver and every lane on 11 Dec (Amendment D).
- **Token limits.** A warm-up has no limit wait, so 12 units ended before a session on a token at its limit (Amendment
  E). Units waited in place at later limits.
- **Pins check timeouts** under box load stopped launches before any session (Amendment F); the lanes now retry them.
- **Three units stopped after sessions**: q118 and q222 on folders the harness could not delete (EPERM), and q184 on a
  git error. The blind read of 16 Dec returned "abandoned". The frozen resume mode refused these arms, so Amendment J
  reran the six cut-off seeds, and all six ended with exit 0.
- **Leftover processes.** Agents left test runs and watchers alive after a session ended. They held folders (the q118
  and gr3 EPERM stops) and, on 19 Dec, a driver lane's output pipe. The frozen harness has no process-tree kill at
  session end; the next freeze needs one.
- **The status checks** above printed some single-session outcomes before the read.

## What this means for hippo

- **Hippo works on Sonnet.** With hippo, Sonnet repeats a corrected mistake 10.9 times in 100 the first time the lesson
  applies, against 83.0 with built-in memory alone, and later applies stay low (9.4 in 100).
- **Hippo reaches the level of hand-written perfect rules** (12.6 in `CLAUDE.md`, 14.1 from the hook).
- **A plain memory that saves every correction is close behind** (14.9), and A2 shows no difference. Here the memory
  stayed small: S3's `CLAUDE.md` held 3.2 lines on average at a set N task, 15 at most.
- **How a rule is written matters as much as whether it is saved.** The "No:" label raised repeats by 33.3 points on
  Sonnet and 37.6 on Opus, with the rule text held fixed. File or hook made no difference. Hippo saves every lesson as a
  plain rule.

## Limits (prereg lines 113-119)

- **The same families as round 4.** hippo 3.23's capture fixes came from round 4 failure reads, and the 3.23.1 fix came
  from part 2, all on these families. So S2 is tuned on the test families and S3 is not. This result makes no round 4
  to round 5 improvement claim for hippo.
- **One plain memory.** S3 stands for "save every correction", not for the best possible plain memory.
- **One vendor.** Every arm runs a Claude model in Claude Code.
- **Channel is a bundle.** File and hook differ in wrapper text, in reach to subagents and in survival through
  compaction.
- **Opus** had little room for a label effect on paper (round 3's A4 repeated 0.068); the label still moved it.
- **Descriptive pairs.** S2 against S1 and S2 against S6 are rates side by side, not round 5 tests.
- **Single-session outcomes printed before the read** (section above).

## Files

- [`z0-r5/read.stdout`](z0-r5/read.stdout): the Sonnet read of record, with the sha256 of every input.
- [`z0-r5/read-b2.stdout`](z0-r5/read-b2.stdout): the Opus descriptive read, with its input hashes.
- [`z0-r5/drop-list.json`](z0-r5/drop-list.json): the drop list the Sonnet read used (sha256 `705b3dbe...`).
- [`z0-r4/grading.json`](z0-r4/grading.json): the grading file, the same as round 4's (sha256 `41f96ddf...`).
- [`2026-12-10-z0-round5-prereg.md`](2026-12-10-z0-round5-prereg.md): the frozen prereg (sha256 `f3cccf1f...`).

## Appendix: amendment texts

**Amendment A (11 Dec 2026, 14:37Z, before any round 5 outcome was read).** The Sonnet read (A1, A2, B1, the Sonnet
secondaries, the gates and the drift) runs once every batch 1 unit has `run/exit.txt`. It does not wait for the Opus
cells. The Opus cells, which get no verdict, get a descriptive read once every batch 2 unit ends. Reason: the first 3
hours of the run used about 0.1 of a weekly token per $17 of recorded spend, about half the rate the budget assumed, so
the Opus cells may end near or after 22 Jan. No primary uses an Opus cell. Every gate, cut, family, test and level stays
as frozen. This text lives outside the frozen tree until the run ends, because a commit on `exp/r5` would change the
pinned commit under the running units; tag `z0-r5-amend-A` on the freeze commit carries the same text.

**Amendment B (11 Dec 2026, before any round 5 outcome was read).** Three Console API keys from the founder run 9 batch
1 units in three extra lanes, so up to 6 units run at once (round 4 ran 6 under its Amendment G). `Z0_CONSOLE_KEY_3`
runs hu3, q256 and q14; `PT_CONSOLE_KEY` runs q133 and q238; `Z0_CONSOLE_KEY_4` runs q145, q222, q135 and q203. The keys
reach the same model through the same frozen runner and harness (`-TokenVar`, no token schedule); only the billing
differs, and every arm of a unit runs on the same key. Each key's units keep the expected spend under about two thirds
of its credit, because the harness reads a credit error as a failed session. The width cap of 3 still holds for the
subscription lanes. Reason: tokens 2 and 3 alone put the Sonnet read near the end of December. Tag `z0-r5-amend-B`
carries this text.

**Amendment C (11 Dec 2026, before any round 5 outcome was read).** A unit stopped by the operator is never resumed. Its
folder moves to `C:/z0-runs/r5/stopped/<seq>-w1-stopped<n>`, is never read, and the unit reruns from its first cell in a
fresh `<seq>-w1` folder (as round 4 part 2's Amendment C). First use: hu3 (Console lane, `Z0_CONSOLE_KEY_3`) stopped at
16:13Z with no session run, because its first `pnpm install` copied every package and passed the 30-minute setup limit.
Tag `z0-r5-amend-C` carries this text.

**Amendment D (12 Dec 2026, before any round 5 analysis was run).** At 11 Dec 17:38:22Z a closed console window sent
Ctrl+C to the driver, the Console lanes and every unit launcher. The six ab-run processes kept running, and no cell was
stopped, rerun or dropped. q133, q145 and q256 finished every cell; the operator wrote their `run/exit.txt` as 0 from
evidence (the closing Records line of `ab-run.mjs:560`, no `ABANDONED`, a clean `run.err`), with `exit-note.txt` beside
each folder. q12, q118 and q212 still run; `exit-watch.ps1` holds their process handles and writes each `run/exit.txt`
from the real exit code. The driver restarted with its lock moved off the claims folder, and its lanes count those three
units against the width cap of 3 until they exit. Every round 5 task now runs with no window (`conhost --headless`). Tag
`z0-r5-amend-D` carries this text.

**Amendment E (12 Dec 2026, before any round 5 outcome was read).** From 15:26Z to 16:06Z the driver started 12 batch 1
units (q105, q140, q188, q226, q253, q162, q156, q132, q184, q190, gr3, q254) on `Z0_SUB_TOKEN_3`, which was at its
weekly limit. The harness warm-up has no limit wait, so each unit ended with exit 1 before its first session: none has a
`runs.jsonl`, and each warm-up record shows `usage_limit_reached`. No session ran and no cell was dropped. The operator
stopped the driver by process id, moved the 12 folders to `C:/z0-runs/r5/stopped/<seq>-w1-stopped1`, freed their claims
and restarted the driver. Each unit runs again from cell 1, as the hu3 rerun of 12 Dec 04:05. The driver now starts each
unit on the token schedule's due line, and it sets aside and restarts after 15 minutes any unit whose warm-up hits a plan
limit before a session. The harness is unchanged. Tag `z0-r5-amend-E` carries this text.

**Amendment F (13 Dec 2026, before any round 5 outcome was read).** Two batch 1 units stopped at the launch pins check,
before any session: unit 6 (q188, 12 Dec 23:31Z, driver) and unit 22 (q135, 13 Dec 00:19Z, `Z0_CONSOLE_KEY_4`). In
each, `poetry --version` ran past the check's timeout (spawnSync ETIMEDOUT) while the box was loaded. The launcher made
no folder, so neither unit has data.

1. `console-lane.sh` and `drive-r5.sh` now retry a pins check that fails with ETIMEDOUT, as they retry a box-check
   refusal (120 s apart, at most 30 tries). A pin mismatch still stops the unit. The driver's running lanes keep the code
   they loaded; the change reaches the driver at its next start. `s5-run.ps1` is pinned and does not change.
2. Unit 22 reruns on `PT_CONSOLE_KEY` after that key's running lane ends (task `z0-r5-next-pt2`). Unit 6 reruns on
   `Z0_CONSOLE_KEY_4` after that key's running lane and its next queue (units 18, 17) end (task `z0-r5-next-key4b`). Both
   go through `console-after.sh` (Amendment C), which now takes a lane-end count (`AFTER`). At most 6 units run at once
   (Amendment B).
3. q118 (exit 1, 12 Dec 23:13Z) and q222 (exit 1, 13 Dec 00:16Z) stopped after they had recorded sessions, when the
   harness could not delete a folder (EPERM). They are not resumed and not rerun: a started unit is never resumed
   (prereg).

**Amendment G (14 Dec 2026, before any round 5 outcome was read).** Both subscription tokens reached their weekly limit
on 13 Dec near 21:20Z (token 3 resets 16 Dec 01:00Z, token 2 resets 19 Dec 04:00Z). The three driver units (q132, q156,
q184) wait in place, as the harness does at a plan limit. `Z0_CONSOLE_KEY_4` is idle with about $80 of recorded room
after q188.

1. Unit 14 (gr3, 210 positions) runs now on `Z0_CONSOLE_KEY_4` through `console-lane.sh` (task `z0-r5-lane-key4c`), as
   in Amendment B. Same frozen harness, arms, seeds and model; only the key differs.
2. One unit only, so a worst-case cost ($0.142 per session, the highest seen) leaves room. A second unit goes on this key
   only if gr3's real cost leaves room for it at the same worst rate.
3. At most 6 units run at once (Amendment B): 5 with this lane.

**Amendment H (14 Dec 2026, before any round 5 outcome was read).** The width cap of Amendment B (at most 6 units at
once) exists to limit box load. The three driver units that wait on the subscription limit (q132, q156, q184) run no
session and add no load until 16 Dec 01:00Z.

1. From now, the cap counts only units that run sessions: at most 6 of those at once. Units that wait at a plan limit do
   not count.
2. Unit 20 (q173, 189 positions) runs now on `Z0_CONSOLE_KEY_3` beside hu3 (task `z0-r5-lane-key3c`), not after it. Key 3
   forecast: $25.82 recorded + hu3 rest at most about $5 + q173 at most about $27 (the highest rate seen, $0.142 a
   session) = about $58 of $100.
3. The launch still passes the box check and pins check (Amendment F retries). Same frozen harness, arms, seeds and
   model.

**Amendment I (14 Dec 2026, before any round 5 outcome was read).** Keith approved more Console credit (14 Dec, "go").
Before any top-up, keys 3 and 4 hold room for one more unit each at the highest rate seen ($0.142 a session).

1. Unit 15 (q254) runs on `Z0_CONSOLE_KEY_3` now (task `z0-r5-lane-key3d`). Key 3: $29.77 recorded, hu3 and q173 rest at
   most about $26, q254 at most about $30: about $86 of $100.
2. Unit 16 (q262) runs on `Z0_CONSOLE_KEY_4` after q14's lane ends (task `z0-r5-lane-key4e`). Key 4: $137.72 recorded,
   gr3 and q14 rest at most about $21, q262 at most about $30: about $189 of $200.
3. Both launches wait until 6 GB of RAM is free (`ram-gate-lane.sh`), because free RAM fell to 4 GB. WSL's page cache was
   dropped to free 5 GB; WSL was not stopped.
4. Unit 13 (q190) waits for the top-up or for the subscription token on 16 Dec 01:00Z. At most 6 units that run sessions
   at once (Amendment H).

**Amendment J (17 Dec 2026, before any round 5 outcome was read).** Keith approved the rerun and the Console credit on 17
Dec ("Yes"), in answer to: rerun the six unfinished Sonnet seeds tonight on the Console credit, up to $56, and use them
in place of the cut-off ones. Three batch 1 units stopped after recorded sessions: q118 (disk error), q184 (git error)
and q222 (disk error). The blind read of 16 Dec 19:30Z returned "abandoned" and stayed sealed. Amendment F point 3 said
that stopped units are not rerun. This amendment replaces that point.

1. **No resume.** The resume mode of the frozen tree refuses these units (`taught-arms`: S6 to S9 read their taught
   lessons, which it cannot rebuild exactly). Dry runs on all three units on 16 Dec gave this refusal and changed no file
   in the run folders.
2. **Rerun by seed.** Each unfinished (sequence, seed) reruns once, from its start, in all seven arms: q118 seeds 2 and
   3, q184 seeds 1, 2 and 3, q222 seed 3. That is 462 sessions. The launcher is `s5-run.ps1 -OnlySeed`, with folders
   `batch1/<seq>-e<seed>`. The frozen harness, pins, arms and model do not change. Round 4 reran single seeds under its
   Amendment E rule.
3. **The read.** Finished seeds (q118 seed 1; q222 seeds 1 and 2) are read from the first folder. The rerun seeds are
   read only from the `-e` folders. The cut-off records of a rerun seed are never read for a test. They stay on disk, in
   the spend and in the hook-hold window. The read reports these as stopped seeds, never as leaks.
4. **One rerun.** A rerun seed that stops again is not rerun.
5. **Why this cannot pick a result.** The choice follows from exit codes, stop messages and record counts. No outcome,
   verdict or code was opened. Every stopped seed reruns, with no selection.
6. **Keys and width.** Three reruns at a time, beside the driver's three units (6 at most, Amendment B).
   `Z0_CONSOLE_KEY_3`: q118 seeds 2 and 3 (196 sessions, at most $27.83 of $32.22 room). `PT_CONSOLE_KEY`: q184 seeds 1
   and 2 (147, at most $20.87 of $23.46). `Z0_CONSOLE_KEY_4`: q222 seed 3 (49, at most $6.96 of $9.56). Token 3 and its
   schedule: q184 seed 3 (70). "At most" is $0.142 a session, the highest Console rate seen. Room is the credit in the
   log less recorded spend.

Check: `node seed-rerun-check.mjs <frozen checkout> <folder with the six dry plans>` (structure only, no outcomes).
