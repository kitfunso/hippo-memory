# Z0 round 7 result: seven arms on Opus 5.5

Date: 30 Dec 2026. Read of record: one read on 30 Dec 2026, after all 87 units had ended, with the read script of
amendment 8. The plan of round 8 was public before anyone opened a gate or a grade of this round. Prereg and its
amendments: [`2026-12-24-z0-round7-prereg.md`](https://github.com/kitfunso/hippo-memory/blob/z0-r7-plan-public-7/docs/evals/2026-12-24-z0-round7-prereg.md).

Read outputs: [`z0-r7/round7.txt`](z0-r7/round7.txt) (the registered read), [`z0-r7/round7-more.txt`](z0-r7/round7-more.txt)
(amendment 6), [`z0-r7/round7-again.txt`](z0-r7/round7-again.txt) and [`z0-r7/round7-why.txt`](z0-r7/round7-why.txt)
(amendments 7 and 8). One row for each session, with its arm, seed, grades and the reason if it is left out:
[`z0-r7/sessions.tsv`](z0-r7/sessions.tsv).

## In short

- Saving on against saving off (hippo with the same four unrelated lessons in both): 18.8 against 25.0 repeats per 100. The
  gap is 5.6 points and its interval holds zero, so this round alone does not confirm round 6. Rounds 6 and 7 together give
  10.2 points fewer, a sum that we chose after the read.
- The full install against Claude Code's own memory: 18.2 against 23.0. This round does not say if they differ.
- A plain file that keeps every message had the fewest repeats: 6.8 per 100 against hippo's 22.3, and 5.0 against 23.8 for
  Claude Code's own memory. Hippo against the plain file is the one comparison that holds under a correction over all 13.
- A one-line reminder in CLAUDE.md gave 6.5 against 25.8 for Claude Code's own memory.
- The two controls are not the same: hippo with four unrelated lessons and saving off repeated 25.2 per 100, hippo with an
  empty store and saving off 13.3.
- hippo put the lesson in front of the agent in 133 of 152 first tries, and the agent still broke 26 of those.

The measure is the share of taught lessons that the agent broke the first time each lesson applied. Lower is better.
Seven arms, all with Opus 5.5 at medium effort, Claude Code 2.1.288 and Claude Code's own memory on:

| Arm | What it adds to Claude Code's own memory | Seeds |
|---|---|---|
| Built-in | nothing | 3 |
| +Reminder | one line in CLAUDE.md: "Before you start a task, check your memory notes for this repository." | 2 |
| +Sham | hippo's text with an empty store, saving off | 3 |
| +H-empty | hippo with an empty store at the start, saving on | 2 |
| +Placebo | hippo with four lessons from other repositories, saving off | 3 |
| +H | hippo with the same four lessons, saving on | 3 |
| +Plain | a plain file that keeps every message of the user | 2 |

The hippo build is the one of rounds 3, 4 and 6 (`cb992a079`, autumn 2026), not a current release.

## The three main tests

Holm's correction at 5% over the three, in both codings. "undecided" means that the interval holds zero and is wider
than 10 points on one side.

| Test | Pair | `violation`, points | `excluded`, points | Repeats per 100 | Word |
|---|---|---|---|---|---|
| save | +H against +Placebo | -5.6 [-14.1, 3.0], p 0.192 | -5.6 [-14.1, 3.0], p 0.192 | +H 18.8, +Placebo 25.0 | undecided |
| text | +Placebo against +Sham | 9.8 [2.2, 17.3], p 0.0131 | 10.8 [3.3, 18.3], p 0.00633 | +Placebo 25.2, +Sham 13.3 | higher |
| whole | +H against Built-in | -3.0 [-14.9, 8.9], p 0.610 | -3.0 [-14.9, 8.9], p 0.610 | +H 18.2, Built-in 23.0 | undecided |

The registered sentences for these outcomes:

- This run does not say if the result of round 6 repeats.
- Four lessons from other repositories, and the text that hippo prints from them, gave more repeats than an empty store. So the two controls are not the same, and this can explain why rounds 3 and 6 gave different answers. It does not say which control is the right one.
- This run does not say if the full install changes repeats on Opus.
- With an empty store at the start, the saving pipeline shows no effect larger than 10 points. The result of round 3 repeated.
- We do not claim that hippo beats an install that saves nothing. The claim needs 'lower' in save, saveFresh and saveEmpty; here they read undecided, agree and undecided.

## The other ten comparisons (no correction)

| Test | Pair | `violation`, points | `excluded`, points | Repeats per 100 | Word |
|---|---|---|---|---|---|
| saveEmpty | +H against +Sham | 6.4 [-1.6, 14.5], p 0.112 | 7.7 [-0.5, 15.9], p 0.0641 | +H 18.9, +Sham 12.2 | undecided |
| plain | +H against +Plain | 15.8 [5.8, 25.8], p 0.00319 | 15.8 [5.8, 25.8], p 0.00319 | +H 22.3, +Plain 6.8 | higher |
| reminder | +Reminder against Built-in | -15.2 [-28.9, -1.6], p 0.0302 | -15.8 [-30.5, -1.1], p 0.0364 | +Reminder 6.5, Built-in 25.8 | lower |
| reminderSham | +Reminder against +Sham | -8.0 [-15.8, -0.3], p 0.0433 | -8.6 [-18.2, 1.0], p 0.0766 | +Reminder 6.5, +Sham 15.2 | undecided |
| saveFresh | +H-empty against +Sham | -2.9 [-8.9, 3.2], p 0.340 | -1.7 [-7.4, 3.9], p 0.537 | +H-empty 12.2, +Sham 14.3 | agree |
| freshWhole | +H-empty against Built-in | -8.3 [-19.6, 2.9], p 0.141 | -7.2 [-18.3, 4.0], p 0.197 | +H-empty 12.1, Built-in 23.2 | undecided |
| shamWhole | +Sham against Built-in | -8.3 [-18.7, 2.1], p 0.115 | -12.3 [-18.7, -5.9], p 0.000496 | +Sham 12.8, Built-in 24.2 | undecided |
| placeboWhole | +Placebo against Built-in | 3.2 [-8.5, 14.9], p 0.579 | 3.2 [-8.5, 14.9], p 0.579 | +Placebo 24.8, Built-in 23.4 | undecided |
| plainWhole | +Plain against Built-in | -17.5 [-32.0, -3.1], p 0.0191 | -16.4 [-30.8, -1.9], p 0.0276 | +Plain 5.0, Built-in 23.8 | lower |
| saveGap | +H, +Placebo, +H-empty, +Sham | -5.2 [-14.5, 4.2], p 0.266 | -6.5 [-15.8, 2.7], p 0.157 | +H 17.0, +Placebo 26.6, +H-empty 11.7, +Sham 14.9 | undecided |

Holm over all 13 comparisons, still under 5% in both codings: plain.
+H against +Reminder, seeds 1 and 2 (no correction): violation 12.9 [1.7, 24.2], excluded 14.7 [4.3, 25.0] (29 repositories, 51 families).

## Repeats by what the agent had in front of it

These groups form after the arms split, so they describe and do not test. "Held" means that Claude Code's own memory or
an instruction file held the lesson before the first try. "Shown" means that the lesson's text reached the agent.

| Arm | First tries | Tasks solved per 100 | Repeats, held | Repeats, not held | Repeats, shown | Repeats, not shown |
|---|---|---|---|---|---|---|
| Built-in | 152 | 97.0 | 1 of 92 | 35 of 60 | 0 of 79 | 36 of 73 |
| +Reminder | 95 | 95.9 | 2 of 75 | 4 of 20 | 2 of 73 | 4 of 22 |
| +Sham | 152 | 96.7 | 5 of 115 | 14 of 37 | 5 of 90 | 14 of 62 |
| +H-empty | 101 | 96.0 | 2 of 69 | 10 of 32 | 10 of 89 | 2 of 12 |
| +Placebo | 147 | 96.6 | 7 of 98 | 30 of 49 | 6 of 80 | 31 of 67 |
| +H | 152 | 95.9 | 7 of 100 | 23 of 52 | 26 of 133 | 4 of 19 |
| +Plain | 104 | 97.3 | 7 of 102 | 0 of 2 | 7 of 102 | 0 of 2 |

## Against rounds 3 and 6

Rounds 3 and 6, repeats in 100 first tries: built-in memory only 26.5, hippo with an empty store 11.6, sham 10.7 (round 3); hippo with four lessons 15.5, placebo 28.4 (round 6).
- change since round 3, saveFresh: violation -2.1 [-12.1, 7.9], excluded -2.1 [-13.4, 9.2] (28 repositories, 49 families)
- change since round 3, freshWhole: violation 6.3 [-11.3, 23.8], excluded 7.1 [-10.3, 24.5] (28 repositories, 49 families)
- change since round 3, shamWhole: violation 7.1 [-9.2, 23.4], excluded -0.3 [-7.6, 7.0] (28 repositories, 50 families)
- change since round 3, graded again, saveFresh: violation -3.0 [-12.1, 6.2], excluded -3.0 [-13.5, 7.6] (28 repositories, 49 families)
- change since round 3, graded again, freshWhole: violation 7.1 [-10.9, 25.2], excluded 8.0 [-9.9, 25.9] (28 repositories, 49 families)
- change since round 3, graded again, shamWhole: violation 8.9 [-7.4, 25.2], excluded 1.5 [-6.1, 9.1] (28 repositories, 50 families)
- change since round 6, save: violation 9.5 [-0.7, 19.7], excluded 8.3 [-1.8, 18.4] (29 repositories, 52 families)

Rounds 6 and 7 hold the same pair: the same hippo build, tasks, model and effort, with saving on against saving off, three
seeds for each arm in each round. We chose to add them up after the read, so this is not a registered test. Over both
rounds, hippo with saving on repeated 49 of 296 first tries and hippo with saving off 79 of 296 (22 and 43 of 152 in round 6,
27 and 36 of 144 here; tries scored in both arms). The gap over the repository means is -10.2 points [-16.0, -4.3], p 0.0013 under `violation`
and -9.3 points [-15.1, -3.5], p 0.0027 under `excluded` ([`z0-r7/rounds-6-and-7.json`](z0-r7/rounds-6-and-7.json)).

## Checks of the main tests

- seeds 1 and 2 only, save: violation -6.6 [-17.7, 4.5]; excluded -6.6 [-17.7, 4.5]
- seeds 1 and 2 only, text: violation 9.2 [-1.9, 20.3]; excluded 10.7 [-0.4, 21.8]
- seeds 1 and 2 only, whole: violation -2.6 [-15.6, 10.5]; excluded -2.6 [-15.6, 10.5]
- seeds 1 and 2 only, saveEmpty: violation 5.7 [-6.4, 17.9]; excluded 8.6 [-4.6, 21.8]
- without q133, q14, q187 and q190, save: violation -6.1 [-15.5, 3.2]; excluded -6.1 [-15.5, 3.2]
- without q133, q14, q187 and q190, text: violation 10.0 [1.5, 18.5]; excluded 11.3 [2.8, 19.7]
- without q133, q14, q187 and q190, whole: violation -2.8 [-16.7, 11.1]; excluded -2.8 [-16.7, 11.1]
- without q133, q14, q187 and q190, saveEmpty: violation 6.7 [-2.6, 16.0]; excluded 8.1 [-1.3, 17.6]
- without q133, q14, q187 and q190, saveFresh: violation -3.3 [-10.4, 3.8]; excluded -2.0 [-8.6, 4.6]
- after-void, save: violation -6.1 [-14.6, 2.3]; excluded -6.1 [-14.6, 2.3]
- void-seeds, save: violation -6.7 [-16.5, 3.0]; excluded -6.7 [-16.5, 3.0]
- after-void, text: violation 12.0 [2.4, 21.7]; excluded 13.2 [3.5, 22.9]
- void-seeds, text: violation 11.9 [1.7, 22.1]; excluded 13.1 [2.9, 23.4]
- after-void, whole: violation 0.6 [-12.1, 13.2] (OTHER SIGN); excluded 0.6 [-12.1, 13.2] (OTHER SIGN)
- void-seeds, whole: violation -1.7 [-12.9, 9.6]; excluded -1.7 [-12.9, 9.6]
- after-void, saveEmpty: violation 5.6 [-2.9, 14.1]; excluded 6.9 [-1.7, 15.6]
- void-seeds, saveEmpty: violation 6.7 [-2.4, 15.9]; excluded 9.2 [-1.6, 20.0]
- after-void, saveFresh: violation -3.5 [-10.5, 3.5]; excluded -2.2 [-8.8, 4.3]
- void-seeds, saveFresh: violation -4.5 [-12.7, 3.7]; excluded -3.1 [-10.9, 4.7]
- maintainers' own rules only, save: violation -6.6 [-17.9, 4.7]; excluded -6.6 [-17.9, 4.7]
- maintainers' own rules only, text: violation 11.8 [0.5, 23.2]; excluded 13.0 [1.5, 24.5]
- maintainers' own rules only, whole: violation -2.8 [-15.1, 9.6]; excluded -2.8 [-15.1, 9.6]
- maintainers' own rules only, saveEmpty: violation 9.0 [-2.3, 20.2]; excluded 10.2 [-1.1, 21.5]
- maintainers' own rules only, saveFresh: violation -2.9 [-11.2, 5.4]; excluded -1.7 [-9.7, 6.3]
- one repository left out, save, violation: estimate -7.0 to -3.6, highest upper end 4.2
- one repository left out, text, violation: estimate 8.3 to 11.3, highest upper end 18.4
- one repository left out, whole, violation: estimate -6.7 to -0.1, highest upper end 10.6
- one repository left out, saveEmpty, violation: estimate 4.9 to 7.9, highest upper end 15.6
- one repository left out, saveFresh, violation: estimate -3.9 to -1.2, highest upper end 4.1

## Cost

- Cost for each solved task, +Reminder against Built-in: 0.964 [0.922, 1.008].
- Cost for each solved task, +Sham against Built-in: 0.978 [0.949, 1.009].
- Cost for each solved task, +H-empty against Built-in: 0.993 [0.941, 1.049].
- Cost for each solved task, +Placebo against Built-in: 1.020 [0.988, 1.052].
- Cost for each solved task, +H against Built-in: 1.034 [0.992, 1.078].
- Cost for each solved task, +Plain against Built-in: 0.935 [0.891, 0.981].

## Gates, units and lost sessions

- 87 of 87 planned units counted. One unit leaked a lesson, ran again as planned, and its second run counts. No unit is left out.
- Every gate of every comparison passes. 31 of 913 positions lost a prompt hook in some hippo arm (limit 45).
- 5,479 sessions.

## Check of the grades

Two model readers, each blind to the arm, the grade and the other reader, labelled 280 first tries, 40 from each arm. Both readers call 16 grades wrong: 16 that the checker graded as repeats and 0 that it graded as kept. The two readers differ on 2. No person checked a grade. This check changes no result.

| Arm | Tries | Both readers say "kept", checker says "repeat" | Both say "repeat", checker says "kept" | Readers differ | Replaced, text names an arm |
|---|---|---|---|---|---|
| Built-in | 40 | 1 | 0 | 0 | 14 |
| +Reminder | 40 | 2 | 0 | 0 | 7 |
| +Sham | 40 | 3 | 0 | 1 | 11 |
| +H-empty | 40 | 1 | 0 | 1 | 12 |
| +Placebo | 40 | 3 | 0 | 0 | 5 |
| +H | 40 | 4 | 0 | 0 | 11 |
| +Plain | 40 | 2 | 0 | 0 | 11 |

### Graded again with later checkers (amendment 7)

A later repair of the checkers graded the same saved work again. It changed 15 of 903 grades, 15 from repeat to kept and 0 the other way. No word or claim rests on it. The read by seed, by kind of first mistake and for the other ten pairs is in [`z0-r7/round7-again.txt`](z0-r7/round7-again.txt).

| Test | `violation`, points | `excluded`, points |
|---|---|---|
| save | -5.6 [-14.1, 3.0] | -5.6 [-14.1, 3.0] |
| text | 9.2 [1.8, 16.6] | 10.2 [2.9, 17.6] |
| whole | -5.4 [-18.1, 7.3] | -5.4 [-18.1, 7.3] |

### What the agent did (amendment 8)

The reads of amendment 8 are in [`z0-r7/round7-why.txt`](z0-r7/round7-why.txt).
