# Z0 round 5: hippo against a plain CLAUDE.md memory, and the rule label and channel. Pre-registration (draft)

Status: draft, 10 Dec 2026. Not frozen. No session runs before the freeze. The founder approved the plan defaults on 10 Dec ("go with your picks"); the outside review (`aipb-paper/plans/z0-r5-review.md`, 12 findings) changed four of them, recorded under Decisions.
Base: `2026-11-10-z0-round4-prereg.md` with all its amendments. Everything not changed below carries over.
Plan: `aipb-paper/plans/z0-r5-plan.html`. Round 4 result: `2026-12-09-z0-round4-result.md`.

## In short

- **Question A.** Does hippo cut Sonnet's first-apply repeat mistakes more than a plain memory that writes each follow-up turn into `CLAUDE.md`?
- **Question B.** Does the "No:" label on a stated rule raise Sonnet's first-apply repeats, when the rule text is perfect?
- **Why.** Round 4 showed that hippo cuts Sonnet's repeats by 39 points against built-in memory (T1). But Sonnet with the taught rules in `CLAUDE.md` (S4) repeated 0.101 against hippo's 0.421 (result lines 83-84). A reviewer will ask if a 20-line memory does as well. Round 4 cannot answer that. It also cannot split the 0.421 into wording, channel and selection.
- **What a win lets the founder say.** A2 win: "hippo cut first-apply repeats more than a plain memory that saves every correction". B1 win: "the 'No:' label on a stated rule raised repeats, with the rule text held fixed".

## Terms

- **First-apply repeat.** As round 4: the first apply of a taught lesson fails (`firstApplyR`), under the `violation` and `excluded` codings. A win needs both codings (`combineCodings`).
- **Cell.** A (repository, family, seed) unit. Each test is `fixedRepositoryT` over cell values, as round 4's T1.
- **Plain memory (S3).** After each follow-up turn, the runner appends that turn's text to the root `CLAUDE.md` of the work tree. It trims the lead label with hippo's own `statedText` regex (`src/surface/capture/extract.ts:363-376`) and drops "Please fix it.". The append comes after the final check (`task.mjs:433`), so no checker sees it. The instruction-file carry (S3 is a twin of A1) moves it to the next task.
- **Channel.** File: the rules sit in `CLAUDE.md`. Hook: a UserPromptSubmit hook prints the same rules under hippo's heading `## Rules from the user`. "Channel" names the delivery path only. The result makes no claim on why a channel differs (review finding 8).

## Arms

All Sonnet arms run `SONNET_MODEL` at medium effort, as round 4.

| Arm | Memory | Seeds |
|---|---|---|
| S1 | built-in memory | 3 |
| S2 | built-in memory and hippo (the newest release at the freeze) | 3 |
| S3 | built-in memory and the plain memory | 3 |
| S6 | no built-in memory; oracle rules in `CLAUDE.md`, clean text | 3 |
| S7 | as S6, each rule opens with "No: " | 3 |
| S8 | no built-in memory; oracle rules from the hook, clean text | 3 |
| S9 | as S8, each rule opens with "No: " | 3 |
| O6 to O9 | as S6 to S9 on `OPUS_MODEL` | 2 |

- Seeds are fixed. The blind seed rule is off for every arm, so round 4's seed rule and Level check do not apply. Each test reads at its nominal level.
- The oracle text is `memoryText` (`lessons.mjs:281`): `- <rule>, because <reason>.`, and a reversal replaces the lesson it supersedes (`withTaught`). It is the text S4 got in round 4.
- O6 to O9 run last, only if the budget allows. They get no verdict.

## Tests

Three primaries, Holm at 0.05 over the three. Holm runs once for each coding, and a win needs both codings. A test whose gate fails stays in the Holm family with no verdict, which can only make the other tests harder to win. Each interval is printed at its own Holm level. A lower repeat rate is better.

1. **A2, S2 against S3.** Cell value S2 minus S3. Primary. Sign: hippo lowers repeats.
2. **A1, S3 against S1.** Cell value S3 minus S1. Primary. Sign: the plain memory lowers repeats.
3. **B1, the label on Sonnet.** Cell value (S7 + S9) / 2 minus (S6 + S8) / 2: the label effect pooled over both channels. Primary. Sign: "No:" raises repeats. A B1 "win" means the interval lies wholly above 0.

Secondary, with intervals and no verdict:
- Channel on Sonnet: (S8 + S9) / 2 minus (S6 + S7) / 2.
- Each cell pair: S7 - S6, S9 - S8, S8 - S6, S9 - S7.
- The same contrasts on O6 to O9, if they run.
- Stale follows after a reversal (round 4's read, result line 117) for S1, S2 and S3. An append-only memory keeps both the old and the new rule.
- `CLAUDE.md` size in lines at the start of each set N task, for S1 and S3.
- S1 drift: S1 round 5 against S1 round 4 on the shared tasks and seeds 1 to 3, as round 4's O1 drift line.

## Result sentences

- **A2.** Win: "hippo cut first-apply repeats by <d> points more than a plain memory that saved each correction." Interval holds 0: "no difference shown between hippo and the plain memory". Interval wholly above 0: "the plain memory had <d> fewer first-apply repeats than hippo". The doc says "hippo matches the plain memory" only when the high bound is below +0.15, the margin of round 4's T2 (c).
- **A1.** Win: "saving each correction into `CLAUDE.md` cut repeats by <d> points against built-in memory". Interval holds 0: "no difference shown between the plain memory and built-in memory". Interval wholly above 0: "the plain memory had <d> more first-apply repeats than built-in memory".
- **B1.** Win: "the 'No:' label raised first-apply repeats by <d> points with the rule text held fixed". Interval holds 0: "no label effect shown". Interval wholly below 0: "the 'No:' label lowered first-apply repeats by <d> points".
- If Holm stops before a test whose interval clears 0 at the nominal level, the doc says "no verdict under Holm" and gives the estimate.
- A test whose gate fails (next section) gets no verdict. The doc gives its estimate, marked as such.

## Gates

G1 to G5 carry over from round 4, with these changes:

- **G1.** The hook-text void splits. hippo's mark in a non-hippo arm still voids. The text "hook additional context" voids only outside `PROMPT_HOOK_ARMS` (the hippo arms and S8, S9, O8, O9).
- **G2.** S6 against S1, in place of S4 against S0 (round 5 has no S0). It must win, as round 4's G2 did.
- **Plain-memory store gate.** At each first apply in S3, the lesson's trimmed rule must be in the root `CLAUDE.md` at the start of that task. The share must be at least 95%. Below that, A1 and A2 get no verdict.
- **Delivery gate.** In S6 to S9, the rule text must be in the request body at the first apply. The proxy log shows this. The share must be at least 95% in each arm. Below that, B1 gets no verdict.
- **Hook timeouts.** `hookCancels` is recorded for round 5. A position where a prompt hook timed out is dropped in every arm, as round 4 Amendment B. Hook voids must be at most 5% of positions.
- **Request bodies.** For one session per channel, the result appendix prints the rendered request body from the proxy log. The read step pulls these from the proxy log; no tool before the freeze builds them.
- **Subagents and compaction.** Each cell records subagent calls and `compact_boundary` events. A sensitivity read leaves those cells out.

## Inputs

- **Repositories and families.** Round 4's 29 repositories and 52 families, with round 4's drops: the 4 `flippedLessons` and 7 `droppedTasks` in `docs/evals/z0-r4/grading.json`, which include the G5 round 2 list. The flipped lesson `q145-f2-l1` removes family q145-f2, so 53 families run and 52 are read.
- **The cut.** Each (sequence, seed) stops after its last first apply, where a first apply is the first apply of each taught lesson, not of each family (`ab-run.mjs`, `cutAtLastFirstApply`). A family cut would drop all 30 reversal first applies. The dry run (`docs/evals/z0-r5/dry-run.stdout`) keeps all 30, so the stale-follow read keeps its data.
- **Spend.** The approved figure is $5,000, as round 4 (founder, 13 Nov). The sessions use subscription tokens, so the figure is a measurement, not a cash stop. The projection is $1,981, or $2,476 with the 1.25 margin (`docs/evals/z0-r5/budget.stdout`). The width cap is 3. If spend runs short, Opus seed 2 goes first, then Opus seed 1.
- **The tree.** Branch `exp/r5`: the hippo release under test plus the round 5 harness. hippo 3.23.1 (change 5 from part 2) ships 11 Dec. `exp/r5` moves onto it before the freeze, and S2 runs that build. Freeze tag `z0-r5-freeze-1`.
- **Claude Code.** The pinned version and the pins file carry over. A new pin needs an amendment before the pilot.

## Order

1. Part 2 block 2 ends and is read.
2. The harness slice is built and tested.
3. A smoke run puts one S3 cell and one hook cell through G1 and both new gates.
4. A size run (`z0-size-sim` on the round 5 design at round 4's S4, S1 and S2 spreads) prints each primary's smallest detectable effect at 80% power.
5. The budget check (`z0-budget` on the round 5 design) gives a projection, a launch-width cap and the cut order.
6. The dry run lists every arm with its seeds and its cut. Then the freeze and this file are fixed.
7. Run A and the Sonnet cells of Run B. hookHold applies to every prompt-hook arm.
8. The Opus cells, if the budget allows.
9. The blind gate block, then the read and the unblind.

## Stages and their checks

| Stage | Check that closes it |
|---|---|
| Arm table | `checkTable` passes with S3, S6 to S9 and O6 to O9. It throws on a bad `wording` or `refMemory` value. Round 3 and round 4 rows are byte-identical. |
| Wording | `memoryText(taught)` is unchanged; `memoryText(taught, 'correction')` opens each line with "No: ". |
| Plain memory | A unit test: `No: X, because Y. Please fix it.` becomes `- X, because Y` in the root `CLAUDE.md`. The checked diff (`stage.finalPost`) holds no `CLAUDE.md` line. |
| Hook cells | A unit test: the hook prints `## Rules from the user` and one bullet per rule. G1 does not void a hook arm for the hook text, and still voids it for hippo's mark. |
| Smoke | Item 3 of Order passes. Result, 11 Dec (`C:/z0-runs/r5/smoke-root/smoke/w2`, q256, seed 1, positions 0 to 6, 14 sessions): no session void under G1, S8 included; at the first apply, S3's `CLAUDE.md` held the rule (`memoryHeld` true) and S8's request carried it (`ruleSent` true). Attempt 1 (`smoke/w1`) cut at 6 tasks and stopped before the first apply, so it tests neither gate. |
| Size | Item 4 prints each primary's smallest detectable effect. If B1's is above 15 points, the founder gets the figure and the choice: run or drop B1 from the primaries. Result, 11 Dec (`docs/evals/z0-r5/size.stdout`, 2,000 sims, both codings, level 0.05/3): A2 17.5 points, A1 19.5, B1 10.0; at the upper-bound spreads 20.0, 24.0 and 13.0. B1 is under 15, so it stays a primary. The run used 53 families (q145-f2 in) and treats S6 to S9 as independent copies of round 4's S4. |
| Budget | Item 5 passes. |
| Freeze | One tag; the pins check passes. |

## What gets published, whatever the result

A1, A2 and B1 with their verdicts or "no verdict"; every secondary contrast; each arm's first-apply and later-apply repeat rates; both new gates' shares; the request-body samples; the S1 drift line.

## Limits, stated now

- **The same families as round 4.** hippo 3.23's capture fixes came from round 4 failure reads, and the 3.23.1 fix came from part 2. Both used these families. So S2 is tuned on the test families and S3 is not. The result makes no round 4 to round 5 improvement claim for hippo.
- **One plain memory.** S3 is one simple design. It stands for "save every correction", not for the best possible plain memory.
- **One vendor.** Every arm runs a Claude model in Claude Code.
- **Channel is a bundle.** The file and the hook differ in wrapper text, in reach to subagents and in survival through compaction.
- **Opus.** Opus with the rules in `CLAUDE.md` repeated 0.068 in round 3 (A4), so the Opus cells have little room for a label effect.

## Decisions

1. **S3 stores the trimmed turn** (review finding 1). The raw-turn default would give S3 the label defect that hippo 3.23 removes.
2. **The runner writes S3's memory** (review finding 2), not a prompt hook. A hook can save the task request and writes into the checked diff.
3. **B1 pools both channels on Sonnet as the one primary B test** (review findings 6 and 7). The Opus cells run last with no verdict.
4. **Sonnet cells run 3 seeds** (review finding 6). The Opus budget pays for the third seed.
5. **S2 runs the newest hippo release at the freeze** (founder default, 10 Dec).

## Amendments

None yet.

## Pre-freeze events

- **11 Dec 11:09Z, accidental launch.** A test of the launch driver ran the real runner on the real root by mistake: a fake `powershell` on PATH was written as `C:/...`, and Git Bash splits PATH on the colon. Three Sonnet units (q12, q118, q212) ran for about 2 minutes on token 2. Four sessions finished ($0.285), and up to three more were stopped. The folders are kept aside in `C:/z0-runs/r5/accident-lane-test` and are never read for any test. No result of these sessions was looked at. The scored root was left empty (`C:/z0-runs/r5/root/batch1`, 0 entries at 11:30Z). Record: `C:/Users/skf_s/Documents/z0-r5/BUILD.md`.
