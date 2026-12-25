# Z0 round 6 result: saving the user's corrections cuts Opus's repeat mistakes, 15.5 in 100 against 28.4 with saving off

Date: 24 Dec 2026. Read of record: one read on 24 Dec 2026 at 14:42Z, after all 58 units had ended. The read script is
the frozen one at `z0-r6-freeze-1` (`0f8b2ddd6`) with the four fixes of amendment 14, which came before any read. Prereg:
[`2026-12-22-z0-round6-prereg.md`](2026-12-22-z0-round6-prereg.md) (the frozen text and its 15 amendments), on top of
[`2026-11-10-z0-round4-prereg.md`](2026-11-10-z0-round4-prereg.md). Read outputs:
[`z0-r6/memory-on.txt`](z0-r6/memory-on.txt) (the primary; "line N" below cites it) and
[`z0-r6/memory-off.txt`](z0-r6/memory-off.txt) (the memory-off pair; cited as "off line N").

Round 3 could not say that the saved corrections cause hippo's gain on Opus, because its control did as well as hippo.
That control had an empty store, and an empty store prints a text that sends the agent to look elsewhere. Round 6 runs
the same build again with a control whose store is not empty.

Arms, all on Opus 5.5 (`claude-opus-5-5`) at medium effort, Claude Code 2.1.288 and hippo 1.71.0:

| Arm | Claude Code's own memory | hippo | Seeds |
|---|---|---|---|
| O2 | on | four filler lessons, saving on | 3 |
| O5 | on | the same four filler lessons, saving off | 3 |
| O3 | off | as O2 | 1 |
| O4 | off | as O5 | 1 |

The filler lessons come from other repositories and share no topic with the tasks. Saving is the one planned change
between the two arms of a pair.

The measure is round 5's: the share of taught lessons that the agent broke the first time each lesson applied
(first-apply repeats), under the `violation` and `excluded` codings. Lower is better.

## Headline

- **The primary test is result 1: saving lowers repeats.** O2 minus O5 is -0.141 [-0.206, -0.076], p 0.00012, under
  `violation` and -0.130 [-0.194, -0.066], p 0.00028, under `excluded` (line 10). Prereg sentence: "Saving the user's
  corrections lowered repeats by 14.1 points on Opus, beyond built-in memory and hippo's own text."
- **Rates: 15.5 in 100 with saving on and 28.4 with saving off** (line 7). In plain counts, Opus repeated 22 of 152
  corrected mistakes with saving on and 43 of 152 with saving off (lines 14-15).
- **With Claude Code's own memory off, the gap is larger.** Opus repeated 19 of 47 with saving on and 37 of 47 with
  saving off (off lines 14-15). O3 minus O4 is -0.375 [-0.539, -0.211], p 0.00007, under both codings (off line 10). This
  pair has one seed and is secondary.
- **Every other read agrees.** The repository-fixed test of rounds 3 to 5, the maintainers' own rules alone, each
  repository left out in turn, two other family lists and two reads without void sessions all stay below 0 (below).
- **Every gate passes** in both pairs (line 5; off line 5), and no session leaked.

The rates on line 7 are least-squares means. The primary test takes the plain mean over repositories, which is 0.155 for
O2 and 0.297 for O5. So the two rates on line 7 differ by 12.9 points, as line 11 does, and the primary by 14.1.

## The preregistered test

One primary test, so there is no Holm step. The unit is the repository: a paired t test over the repository means,
two-sided at 5%. A result needs both codings.

| Test | Pair | `violation` | `excluded` | Units | Repositories | Result |
|---|---|---|---|---|---|---|
| Primary, memory on | O2 - O5 | -0.141 [-0.206, -0.076], p 0.00012 | -0.130 [-0.194, -0.066], p 0.00028 | 152 / 151 | 29 | 1: saving lowers repeats |
| Secondary, memory off | O3 - O4 | -0.375 [-0.539, -0.211], p 0.00007 | -0.375 [-0.539, -0.211], p 0.00007 | 47 / 47 | 28 | 1, one seed, no verdict |

## Secondary reads (no verdict)

| Read | `violation` | `excluded` | Source |
|---|---|---|---|
| Memory on, the fixed-repository t test of rounds 3 to 5 | -0.129 [-0.227, -0.031] | -0.118 [-0.216, -0.019] | line 11 |
| Memory on, maintainers' own rules only | -0.162 [-0.239, -0.085] | -0.151 [-0.227, -0.074] | line 12 |
| Memory on, one repository left out | -0.152 to -0.129, highest upper end -0.067 | not planned | line 13 |
| Memory on, round 3's family list (53 families) | -0.136 [-0.199, -0.072] | -0.130 [-0.194, -0.066] | [`memory-on-round3-families.txt`](z0-r6/memory-on-round3-families.txt) |
| Memory on, without the seven families whose first lesson this build cannot save | -0.149 [-0.223, -0.075] | -0.136 [-0.209, -0.063] | [`memory-on-saved-families.txt`](z0-r6/memory-on-saved-families.txt) |
| Memory on, no position after a void session (amendment 9) | -0.145 [-0.213, -0.077] | -0.133 [-0.201, -0.066] | [`memory-on-after-void.json`](z0-r6/memory-on-after-void.json) |
| Memory on, no (repository, seed) with a void session (amendment 9) | -0.144 [-0.222, -0.067] | -0.144 [-0.222, -0.067] | [`memory-on-void-seeds.json`](z0-r6/memory-on-void-seeds.json) |
| Memory off, maintainers' own rules only | -0.304 [-0.473, -0.134] | -0.304 [-0.473, -0.134] | off line 12 |
| Memory off, one repository left out | -0.407 to -0.352, highest upper end -0.189 | not planned | off line 13 |

The two amendment 9 reads print "G4 failed", as the prereg says they would, because they drop positions on purpose.

## Where the gain sits

These groups form after the arms split, so they describe and do not test (lines 14-15; off lines 14-15).

| Arm | Own memory held the lesson | Repeats when held | Repeats when not held | Lesson shown | Repeats when shown | Repeats when not shown |
|---|---|---|---|---|---|---|
| O2 saving on | 104 of 152 | 6 of 104 | 16 of 48 | 137 of 152 | 20 of 137 | 2 of 15 |
| O5 saving off | 100 of 152 | 9 of 100 | 34 of 52 | 79 of 152 | 6 of 79 | 37 of 73 |
| O3 saving on, memory off | 0 of 47 | none | 19 of 47 | 40 of 47 | 15 of 40 | 4 of 7 |
| O4 saving off, memory off | 0 of 47 | none | 37 of 47 | 1 of 47 | 1 of 1 | 36 of 46 |

Claude Code's own memory held about two lessons in three in both arms. Most of the gain comes from the other third: there
the agent repeated 16 of 48 with saving on and 34 of 52 with saving off.

## Records

| Arm | Records | Invalid | Void | Leaked | Corrections saved at teach | Spend at list price |
|---|---|---|---|---|---|---|
| O2 | 913 of 913 | 3 | 10 | 0 | 137 of 162 | $336.67 |
| O5 | 913 of 913 | 2 | 16 | 0 | saving is off | $330.06 |
| O3 | 311 of 311 | 1 | 1 | 0 | 49 of 54 | $118.13 |
| O4 | 311 of 311 | 1 | 0 | 0 | saving is off | $130.40 |

- All 2,448 planned sessions have a record (line 1; off line 1). The recorded spend is $915.26, and seven sessions have no
  recorded cost (lines 2-3; off lines 2-3).
- Every fill that ran held its four rows. The store changed in 906 of O2's sessions and in none of O5's, so saving off held
  (lines 2-3). The memory-off pair is the same: 309 and 0 (off lines 2-3).
- A void session read a file outside its own folder. An invalid session has no usable result.
- Lost prompt hooks dropped 23 positions of the memory-on pair and 9 of the memory-off pair, from both arms alike
  ([`memory-on.drop-list.json`](z0-r6/memory-on.drop-list.json), [`memory-off.drop-list.json`](z0-r6/memory-off.drop-list.json)).
- Family q145-f2 has no pair left in either read, and q12-f5 seed 1 has none under `excluded` (lines 8-9; off line 8).

## What happened during the run

The prereg's amendments hold the full record. The ones that touched sessions or outcomes:

- **Five stopped units ran again from their first task** (amendments 11 and 12). Our own priority script tied programs of
  different units together, so the end of one unit stopped others. The stopped folders are not in the read.
- **Two status checks printed task outcomes before the read** (amendments 7 and 15). The first showed if five sessions of one
  unit solved their task. The second showed the first-try result of five memory-off tasks. No decision used them.
- **The number of units that ran at once went from three to six, and then to ten** (amendments 5 and 13). Both arms of a pair
  always ran in one unit, one session at a time and in turn.

## What this means for hippo

- **Saved corrections carry the gain on Opus.** Round 4 showed the same on Sonnet: 42 in 100 with hippo and 82 with
  capture off. Round 6 now shows it on Opus.
- **It answers round 3's open question.** Round 3's sham repeated 10.7 in 100 and hippo 11.6. Here the control with a filled
  store repeats 28.4 and hippo 15.5. No test joins the two rounds, because checkers, environments and dates differ.
- **There is room left.** With saving on, 20 of the 22 repeats came after the lesson had been shown, by any route.
  Round 5 found one cause, the "No:" label. Hippo strips that label since 3.23.0, and this round ran 1.71.0, the build
  of round 3.

## Limits

- The build is hippo 1.71.0, so the result compares with round 3. It is not the current release.
- hippo 1.71.0 saves no row for 7 of the benchmark's 64 lessons. They stay in the primary, where they pull it towards 0.
- The control is hippo with saving off. It is not a test against another memory system.
- One model, one agent, and one opening ("No:") for the correction messages.
- hippo's authors built the benchmark. The run code and the per-session records of this round are not in this
  repository yet.

## Files

- [`2026-12-22-z0-round6-prereg.md`](2026-12-22-z0-round6-prereg.md): the plan, public before the read at tag `z0-r6-plans-public-6`
- [`z0-r6/`](z0-r6/): the read outputs, with local paths shortened
