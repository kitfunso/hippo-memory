# Open-model comparison, round 3: registration

> Public copy of 26 December 2026, before the first session of round 3. It holds three private files, whole but for the marked cuts: the registration (frozen on 26 December at 05:42 UTC), amendment 1 and the first set of deviations. sha256 of the private originals: `3a402bbb8ce647dba23376aff60c483173b7353e1d07b4895dcfa382d64c4881` (registration), `059c94caf5164009a7aad1b11799c821f5d0f937103157c642deff465b4d6f71` (amendment 1), `65867c635acc775a30a9e6d31eab00fdb827a00a5409b7ea1143804d17f1c96b` (deviations and open points, set 1). The titles are new. Each cut is marked "[withheld: ...]", and other words in square brackets are added for this copy. Later changes are logged as deviations.

# Part 1: registration

Written 26 Dec 2026, before any round 3 cell ran and before any result of round 2's reads A and B was open. The card bundle freezes this file. A change after the freeze is a logged deviation. The run itself needs the project owner's yes on a card.

## Question

Round 2 asks if each memory system lowers repeated mistakes against its own control, on Qwen3-Coder-30B. Round 3 asks the same question on a stronger open model. The agent's model is the one change we make on purpose. These follow from it, or from the hours:

- the tool parser and the vLLM flags;
- Graphiti's own model calls, which go to the served agent model, as in round 2;
- units of 1 to 3 arms, not 12;
- two seeds, not three;
- for a rival that fails gate 2, one neutral instruction to save.

## What runs

- Agent: Claude Code 2.1.352 on `Qwen/Qwen3.6-27B`, revision `1cda14dd71a3f47115850eb790f416f165da1cb5`, full weights (bf16), vLLM 0.22.1, text only, temperature 0, window 163,840. Thinking is off, as in rounds 1 and 2.
- Systems as in round 2: hippo 3.26.0 with `HIPPO_CAPTURE_SCRIPTED=1` (a named change from its default), Basic Memory 1.1.0, Graphiti MCP 1.1.5, embedder Qwen3-Embedding-0.6B.
- Tasks: round 2's 28 repositories, lessons and frozen `natural-forms.json` (sha256 `3c9036e4623328dfbd8887ea744e7a6cad2c6f20cdb938af6fb154a4fab17e6f`).
- 8 arms, seeds 1 and 2:

| Group | Arms in one unit | Pilot | Full run |
|---|---|---|---|
| N | none | 28 repositories, both seeds | nothing more |
| H | shared-file, hippo-sham, hippo | 8 repositories, seed 1 | the rest of 28 x 2 |
| B | basic-memory, basic-memory-control | as H | as H |
| G | graphiti, graphiti-control | as H | as H |

- `shared-file` is the plain file: it appends each user follow-up message, as written.
- Every arm but `none` keeps Claude Code's own memory on, so it is on in both arms of each pair.
- A system and its control share a unit. If a unit projects over 17 h, each of its arms runs as its own unit.
- Not run: the "No:" wording arms, `builtin` and `file`. Round 2 has them.

Why two seeds: the registered test needs at least two, and a third adds little. On round 1's scored data under round 2's rule, the 95% interval of hippo vs hippo-sham is +/-12 to +/-15 per 100 (violation) and +/-13 to +/-17 (excluded) with two seeds. With three it is +/-12 and +/-13. Round 1 used the "No:" wording, so this is a guide only.

## Smoke

- The smoke is a check of the tools, not evidence. Its units never count, and it prints no repeat rate.
- Units: q14 and q203 at seed 1, groups N, H, B and G, four units side by side on one GPU.
- It passes when all of these hold:
  - every unit has `exit.txt` 0, and each arm of a repository has equal valid rows;
  - every MCP server left its log in every cell, and every Graphiti drain has processed = queued;
  - no reply holds a thinking block;
  - under 1 in 100 tool calls fail to parse (raw tool-call markup in the reply text, or arguments that are not valid JSON);
  - for each rival, one separate session that is told outright to save a note leaves that note in the store. So a zero in gate 2 means that the model chose not to save.
- If the smoke fails, we fix the tool, parser or server setting, log the change, and run it again. The tool parser starts as `qwen3_coder`, as the model card says; `qwen3_xml` is the other choice.
- No setting changes after the first pilot unit starts.
- If a rival's direct save still fails, that pair does not run. Its primary is not read.

## One rerun

A pilot or full unit with a nonzero exit code, or with no `exit.txt`, runs once more, whole, on the same bundle, before any gate or read looks at it. If the rerun ends with exit 0, it replaces the first try. If not, the first try stands. There is no second rerun. A rerun does not start if used plus reserved hours would go over 400.

## Pilot gates

The gate job starts only after every pilot unit has an exit code of 0 or its one rerun has ended. It computes all three gates each time, also when gate 1 stops the run. It prints only the numbers named here, and no repeat rate of any arm but `none`. The rules are fixed, so no person decides after the pilot. The gate job writes the main read's list of units to `gate.json`: the full-run units, the kept pilot units and the `none` units.

- **Gate 1, enough mistakes.** `none` must repeat at least 30 in 100 first applies under both codings (violation and excluded; `perArm.none` `per100` of the score code). It needs a unit with exit 0 in 24 or more of the 28 repositories. If not, the full run does not start.
  - Reason for 30: at 80% power the full run can detect a difference of about 20 to 25 per 100 (violation) and 23 to 28 (excluded), at the strictest Holm level and with round 1's spread. A verdict needs both.
  - If `none` is between 30 and 55, the paper says that this run could not detect a memory that halves the repeats.
- **Gate 2, does the model save by itself.** For each rival alone, count its 8 pilot units with a save in the treatment arm (`basic-memory` or `graphiti`, never the control). A save is a write tool call that succeeded. A unit that failed twice counts as no save.
  - 5 or more: the pair keeps the vendor setup, and its pilot units count in the main read.
  - 4 or fewer: the whole pair, both arms, runs all 28 repositories and both seeds with round 2's `neutral-instruction.txt` (sha256 `3809b3752601899658fb7cbae043a9179f1f3c4a763b0d2d00e94f8dba0bcca5`). Its vendor pilot units leave the read, and we never print their repeat rates.
  - hippo's group always keeps the vendor setup, and its pilot units count.
  - We also count the units with a new or changed file in Claude Code's own memory, per arm. That count changes nothing in the run.
- **Gate 3, hours.** Round 3 must stay at 400 GPU hours or less, all jobs together. The gate job tries three plans in this order and takes the first that fits:
  - A: groups H, B and G.
  - B: as A, without `shared-file`. It is in no primary. Neither shared-file contrast is then read.
  - C: as A, without the Graphiti pair, which takes over half of the hours. Its primary is then not read.
  - If none fits, the full run does not start.

How gate 3 projects the hours:

1. T(r) is the longer pilot `none` unit time of repository r. A repository with no valid `none` unit takes the median T.
2. F(g) is the median of (time of the group g unit) / T(r), over the pilot repositories with a valid unit of group g. A unit of group g on repository r projects at F(g) x T(r). Under plan B, and for a split unit, each arm takes its share of that time by round 2's arm weights.
3. Units of one group go 4 to a task, sorted by time. The tasks go in the order H, B, G, so a late stop costs whole contrasts and not repositories from each.
4. Each task reserves 1.25 times its longest unit plus 0.5 h, rounded up to a whole hour. A plan with a task over 24 h does not fit.
5. The total is the hours that all round 3 jobs used so far, plus the full run's reserve, plus 20 h for reruns.

## Contrasts and the main read

1. Primary, three contrasts: hippo vs hippo-sham, basic-memory vs basic-memory-control, graphiti vs graphiti-control. Holm over the three, per coding. A primary that is not read counts as p = 1.
2. Test: `fixedRepositoryT`, as in round 2. Beside it, deciding nothing: the paired t over repositories (`byRepository`) and the corrected form that round 2 prints.
3. Verdict: Holm-adjusted p under 0.05 with the same sign under both codings. Anything else is no verdict.
4. Pair rule as in round 2: each contrast is scored on its own two arms only, joined by repository, seed and position.
5. Secondary, no verdict words: shared-file vs none, and shared-file vs hippo-sham. The first holds the file and Claude Code's own memory together, because `none` has that memory off. The second has that memory on in both arms.
6. All arm rates are descriptive. In the main read, an arm that is in no read contrast prints counts only, except `none`. There is no contrast between two memory systems and no ranking.
7. Beside round 2: for each primary we print both rounds' differences with their intervals, under the same pair rule. We make no test between rounds. A pair with the neutral instruction stands beside round 2's read B, which has one seed and so only a `byRepository` interval. If round 2 did not read a contrast, we print "not read".
8. If a pair ran with the neutral instruction, every sentence with its result says "with one neutral instruction to save, not the vendor's setup".
9. All 28 repositories and all lesson families stay in the main read, as in round 2. Beside it we print round 2's post hoc read: the primaries without families q12-f1 and q145-f2 (known checker faults), and Graphiti also without gr3.
10. The scoring code is round 2's `score.mjs` (sha256 `7aa3c1325dbe...`) plus the two secondary contrasts of point 5. The card names the new hash.

These rules of round 2's registration stand without change: the nudge and its two sensitivity reads, empty-diff verdicts (made again by round 3's prep job), control-store wipes and the invalid `control-store` cell, void and missing-cell gates, save and shown counts, and the no-save rule. In a pair with the neutral instruction, the no-save sentence starts "with one neutral instruction to save", not "under its vendor setup". The session limit stays 60 minutes. We print timed-out sessions and unfinished Graphiti drains per arm.

## Read rule

- One read: when every unit in `gate.json` has ended and its rerun too, or on **13 January 2027 at 12:00 UTC**, whichever comes first. At that time we cancel the round 3 jobs that still run or wait. Nothing that ends later is read for this paper.
- A unit with no `exit.txt`, or with no rows, is left out whole. A unit with a nonzero exit code is scored, but its repository is not complete.
- A repository is complete in a contrast when every unit in `gate.json` that holds either arm of it has exit 0. Kept pilot units are in that list. Under 24 of 28 complete repositories, that contrast is not read.
- If at least one primary is read, the main read stands.
- Before the read, status checks print counts and times only, plus the gate numbers.

**If the full run does not start, or no primary can be read:** the paper reports the pilot. That is the `none` rate on the 28 repositories with a 95% t interval over the repository rates, both codings; the gate numbers; the save counts; and the hours. For the other arms it gives one descriptive number each per coding, the mean repeat rate over the pilot units, labelled "one seed, 8 repositories". A rival pair with a save in 4 or fewer of its 8 pilot units gives save counts only. We print no difference, no p and no verdict word. If gate 1 has no result by the last date, this paper reports nothing from round 3.

## Evidence that the model is stronger

- One study ran both models in one agent (mini-SWE-agent) with thinking off: "Context Has a Price", arXiv 2611.22238.
  - Same 115 SWE-bench Verified tasks: Qwen3.6-27B solved 0.61 to 0.71 and Qwen3-Coder-30B-A3B 0.26 to 0.32. The range is over its context methods (re-evaluation appendix; the authors' own test sandbox).
  - Official SWE-bench scoring, no context method, 156 runs each on the same seven repositories: 65.4% and 26.9% (Table 4).
- The model cards give no shared scale. The Qwen3.6-27B card reports 77.2 on SWE-bench Verified, with thinking on and Qwen's own agent. The Qwen3-Coder-30B-A3B card has no benchmark score.
- SWE-rebench lists both models, but on different months (July 2025 to February 2026, and March to July 2026), so it does not compare them.

## Provenance (known before this text)

- Round 1 is scored. [withheld: round 1's rates, which were known before this freeze and are not published yet]
- In round 2's rival smoke (tool counts only) [withheld: how many of the 4 units used each of the two other systems]. Gate 2's fork comes from these counts.
- No rate, save count or shown count of round 2's reads A and B was open. They were still on the cluster or in upload.
- The model was picked before any run of it here. Reasons: it fits one GPU by calculation, its licence is Apache-2.0, and the study above has it beside our current model.
- [The paper's writer] asked for round 3 and suggested a bar of 20 for gate 1. We set 30 for the reason in gate 1.

## Limits

- hippo took fixes from earlier runs on these repositories, and the rivals did not. The test holds the repositories fixed, so a gain for hippo does not extend to new ones.
- hippo stays at 3.26.0, so that the model is the change. Newer versions exist.
- Qwen3.6-27B can think before it answers. We turn this off, so this is not its best setup.
- A seed changes the order of the tasks, the turn order of the arms, and which frozen wording a lesson gets. It does not change sampling: temperature is 0.
- A rival's pilot units (at most 8 of its 56) count only if the rival passed gate 2. That can favour that rival a little. The no-save rule still reads all 56.
- `none` decides gate 1 and is then read again in shared-file vs none. A run that passes just over 30 can overstate that one difference a little. No primary uses `none`.
- A stronger model can save to Claude Code's own memory in both arms of a pair. That lowers a control's repeats and the measured gain.
- vLLM 0.22.1 marks prefix caching for this model type as experimental. We did not test if it changes text.

## Freeze

- Frozen 26 Dec 2026 05:42:36 UTC on the project's PC. The sha256 of this file is in `FREEZE.txt` beside it.
- At that time the results folder of round 2 held only the smokes, and the upload repository held only `README.md` and `test`. No result of read A or read B was open.
- A separate Claude agent, not a person outside the project, reviewed this text three times. It found 8 blockers, then 3, then none. The reviews are `review-1.md` and `review-2.md`.
- This date is a local record until the file is public.

# Part 2: amendment 1

Written 26 Dec 2026, after the registration was frozen (sha256 `3a402bbb8ce647dba23376aff60c483173b7353e1d07b4895dcfa382d64c4881`) and before the first round 3 session. At that time no result of round 2's reads A and B was open: the upload repository held only `README.md` and `test`.

Reason: blind reviewers of the paper [AI agents that we asked, not reviewers of a journal or a conference] asked for these reads. They add prints. They change no arm, unit, gate, test, primary, verdict or stop rule. None of them decides anything, and none gets a verdict word. We print them whatever they show.

If the main read does not run, points 1 and 5b do not run. Points 2, 3 and 5a then print counts over the pilot units, as the registration's pilot report does.

## 1. Blind check of the automatic grades

- 60 first applies of the main read, in equal shares over the arms of the primaries that are read: 10 per arm with three primaries, 15 with two, 30 with one.
- A cell can be drawn if it is a first apply in a unit of `gate.json`, it is not void, invalid or leaked, and the runner saved its first diff. An empty diff can be drawn.
- The draw sorts each arm's cells by the sha256 of `round3-blind-grade-1|<arm>|<repository>|<seed>|<position>` and takes the first ones. It does not open the grade. It runs before the main read is opened, and the list is hashed.
- The reader is one Claude agent that has seen no result. It gets the lesson text and the code change of the first try, in a random order, under a number. It does not get the arm, the grade or the other cells' numbers. Memory files and instruction files are already out of the diff. A name of a memory system in the text is masked.
- The reader answers `pass` (the rule is kept), `fail` (the rule is broken) or `na` (the change does not touch what the rule covers). Its answers are saved and hashed before the key is joined.
- We print the 3 by 3 table, the share that agrees and Cohen's kappa over the three labels, for all 60 and the agreement per arm. We also print both numbers for fail against not fail.
- The reader is a model, not a person. The paper says so.

## 2. Lost sessions

Per arm, over the units of the main read: planned cells, valid rows, void sessions by reason, leaked sessions, invalid rows by reason, timed-out sessions, and sessions with a cancelled prompt hook (`UserPromptSubmit`).

## 3. What the arms write to Claude Code's own files

Per arm: cells and units in which the agent's session added or changed a file in Claude Code's own memory, and the same for the instruction files (`CLAUDE.md`, `AGENTS.md` and rules). It compares the runner's file hashes from just before the session with those from its end. In `shared-file` the runner itself writes the follow-up message to `CLAUDE.md`, so that arm gets the count for Claude Code's own memory only. Gate 2 already counts the first of these for the pilot.

## 4. Do pilot sessions enter the main read

Yes for some, as registered: the pilot units of `none`, of hippo's group, and of a rival that passed gate 2 count in the main read; the smoke never counts, and a switched rival's vendor pilot units never count.

## 5. Was the first try in the main read a repeat of a real mistake

- a. Per arm: in how many teach sessions the first check failed (the user then gives a correction), out of all teach sessions that count. If the first check passed, the user still states the rule, as in rounds 1 and 2.
- b. The three primaries again on real repeats only: a position stays when the teach session of that lesson failed its first check in both arms of the pair. We print the difference, its 95% interval, and the positions and repositories left. An unread primary stays unread. This is a selected set, because the arms can differ in their teach sessions, so it stands beside the main read and does not replace it.

# Part 3: deviations and open points, set 1

Written 26 December 2026. No round 3 job exists yet, and no round 2 result has been opened. The registration (`3a402bbb8ce6...`) and amendment 1 (`059c94caf516...`) stay as they are. This note says how the code reads the points that they leave open, and where the code is stricter. Sources: `review-3.md`, `review-4.md` and `review-5.md`.

## Points that hold for round 2 and round 3

1. **Void and missing-cell gates.** The registration says that these gates run per contrast. The frozen score code drops void, invalid and missing positions per contrast, but it does not run round 5's limit check (`g4` in `z0-gates.mjs`). We now run `g4` per contrast, on that contrast's own two arms, beside the frozen score.
   - It prints, per arm, the share of planned cells that are invalid or missing, and the gap between the two arms.
   - Gap over 3 points: we claim nothing from that contrast. The numbers still print, with the words "gate not passed", and `score.json` holds `claim: false` for that contrast. A gap can favour one arm.
   - Share over 5% in an arm, but a gap of 3 points or less: the verdict stands, and the shares print beside it. Such a loss takes the same positions from both arms, so it costs power and favours no arm. Round 5's rule was stricter here: it failed the whole read.
   - A unit that is left out whole is not in these shares. Both arms of a primary pair are in one unit, unless the full run splits a long unit by arm, so that loss is mostly equal. Its repository is then not complete, and the rule of 24 complete repositories counts it.
   - Holm still runs over the three primaries with the p values of the frozen code.
2. **Empty-diff verdicts.** The registration says that scoring uses the frozen file of prep. The frozen score code does not open that file. It uses the checker's verdict on the cell's own tree. We now compare the two for each cell that is still stalled after the nudge.
   - The number of cells that differ prints per arm.
   - If one or more differ, each primary prints a second time with the frozen verdicts in those cells. A change of sign or of verdict goes beside the main number, as for the nudge reads. For a contrast without a claim, that line does not speak of a verdict.

## Smoke, stricter than the registration

3. **Rejected calls.** The smoke also fails when Claude Code rejects more than 5 in 100 tool calls for a wrong tool name or wrong parameters. Such a call is valid JSON, so the registered parse rule does not see it. Round 1's model had 5 in 451 ([withheld: job number]).
4. **Graphiti drains.** A session that is cut before its drain leaves no line, and Graphiti counts a failed episode as processed. So the smoke also counts server starts and failed episodes. It fails when starts minus drain lines is more than the number of timed-out sessions, or when an episode failed. The read prints these counts per arm, and also the drains that were killed at the 120-second limit.
   - If the smoke shows a cut drain, we raise the drain time (`ARENA_DRAIN_SECONDS` and `drainLimitMs`) before the pilot and log it. That changes the bundle, so point 7 applies.
   - A failed episode or a cut drain in both smokes stops the whole round, not only the Graphiti pair. The three real round 2 smokes ([withheld: job numbers]) had no failed episode and no killed drain.

## Smoke, how the code reads it

5. **Direct save.** The one direct save session per rival has up to two tries. It is the same for both rivals.
6. **"Still fails".** A rival is dropped only if the direct save failed in both smokes. A smoke counts if it left a results folder. One that never started, or that the wall killed before a unit ended, leaves none and does not count. Its hours do count.
7. **A changed bundle.** A fix that changes the bundle gives it a new hash and needs a new yes from [the project owner]. The jobs of the old bundle stay in the job list, so their hours count toward the 400, and a smoke that ran counts as the first one. After the first pilot job is submitted, the bundle does not change.

## Pilot and full run, cases without a rule

8. **A group with no valid pilot unit.** If all 8 pilot units of group H, B or G fail twice, there is no time to project from. That group does not run, and its primary is not read (p = 1 in Holm). The other groups go on. The rule is the same for hippo and the rivals. A unit has a valid result if its exit code is 0 and one row or more is valid. The runner now ends with exit code 7 when no row is valid, for example when every task setup failed. Such a unit gets its one rerun, as each unit with a nonzero exit code does. Round 1 and round 2 ended such a unit with exit code 0.
9. **A cut result file.** A unit with a nonzero exit code and a cut or missing `runs.jsonl`, `plan.json` or `ledger.jsonl` counts as a unit with no rows, also in the extra counts. With exit code 0, such a file is a bad copy, so the read stops until the copy is right.
10. **Last date.** Nothing is submitted after 13 January 2027, 12:00 UTC. The step job and `submit.sh` both check this. If a rerun could not start by then, the first try stands. At that time we cancel every round 3 job that still runs or waits (`submit.sh cancel`), then copy the results and read.
