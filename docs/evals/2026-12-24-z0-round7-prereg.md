# Z0 round 7: one Opus run with every control side by side. Pre-registration

> Public copy of 25 December 2026. The plan was frozen before the first session. This copy went public later that day, after the pilot and while the first main sessions ran, and before anyone read a result. The text is complete: nothing is cut. Changes after the freeze are in the amendments at the end. sha256 of the frozen private original: `e997438c95a6801efbf7ef80f0026e1ef3ddc67acf8a8dbb2083bdc1593d8d10`. The tag `z0-r7-freeze-1` (commit `70159e04c7706bd6b187d5a7ab321e6254c13ca9`) and the test code are not public yet.

Status: frozen on 25 December 2026 at tag `z0-r7-freeze-1`. No session ran before the freeze.
Approval: the founder approved the run on 24 December 2026: two seeds, and a third if there is time, on subscription usage.
Base: `docs/evals/2026-12-22-z0-round6-prereg.md` with its amendments 1 to 15, and through it round 4's registration, for every rule this file does not change (grading, leaks, voids, the two codings).

## Question

Rounds 3 and 6 tested hippo 1.71.0 on Opus with different controls, and the two answers differ.

| Round | Arm | Repeats in 100 first tries |
|---|---|---|
| 3 | built-in memory only | 26.5 |
| 3 | hippo, saving on, store empty at the start | 11.6 |
| 3 | sham: hippo, saving off, empty store | 10.7 |
| 6 | hippo, saving on, four other lessons in the store | 15.5 |
| 6 | placebo: hippo, saving off, the same four other lessons | 28.4 |

Against the sham, hippo was 0.9 points higher (0.6 as a mean over repositories). Against the placebo, it was 12.9 points lower (14.1 as a mean over repositories). The tests below use means over repositories.

No run holds both controls. So nobody can say if the control made the difference, or if the two runs differ for another reason. Round 7 runs both controls, both hippo arms and built-in memory together, on the same tasks, checkers and dates.

## Arms

| Arm | Code | hippo | Store at the start | Saving | Seeds |
|---|---|---|---|---|---|
| Built-in | O0 | none | none | none | 1, 2, 3 |
| +Reminder | A6 | none; one more line in CLAUDE.md | none | none | 1, 2 |
| +Sham | A7 | installed | empty | off | 1, 2, 3 |
| +H-empty | X0 | installed | empty | on | 1, 2 |
| +Placebo | A8 | installed | four lessons from other repositories | off | 1, 2, 3 |
| +H | A9 | installed | the same four lessons | on | 1, 2, 3 |
| +Plain | A3 | none; a script writes each follow-up message into CLAUDE.md | none | the script | 1, 2 |

- **The same in all arms.** Model `claude-opus-5-5` for the session and its subagents; effort `medium`; Claude Code 2.1.288 with its own memory on; round 6's 29 repositories, tasks, repaired checkers, environments and correction messages with the "No:" opening. Each (repository, seed) stops after the last first try of a taught lesson.
- **hippo.** Version 1.71.0 from tag `z0-r4-freeze-9` (`de7ae9797`), the build of rounds 3 and 6.
- **Two by two.** The four hippo arms are every pair of (store empty or four lessons) and (saving off or on). +Sham and +H-empty are round 3's comparison. +Placebo and +H are round 6's comparison.
- **Fillers.** Round 6's list, unchanged (`scripts/token-eval/z0-r6-fillers.json`), saved with the real `hippo capture` before the first task. The unit stops if a filled store does not hold exactly four rows, or if the store of +Sham or +H-empty is not empty at the start.
- **Saving on.** "Saving" means the whole pipeline: the capture hooks, the session-end `sleep` (which also learns from commits and imports Claude Code's own notes), and the agent's own `hippo remember` calls. This run does not split them.
- **Saving off.** +Sham and +Placebo have the same install. The capture hooks are removed, and the same 33 commands do nothing and exit 0: `remember`, `capture`, `learn`, `outcome`, `supersede`, `sleep`, `dedup`, `forget`, `invalidate`, `reject`, `unreject`, `resolve`, `refine`, `import`, `promote`, `share`, `sync`, `decide`, `incident`, `process`, `policy`, `skill`, `brief`, `project-brief`, `note`, `customer-note`, `predict`, `snapshot`, `session`, `handoff`, `wm`, `goal` and `card`. Round 6's placebo blocked the same 33; its registration named 31 and left out `project-brief` and `customer-note`. Round 3's sham blocked the first 4, so +Sham here is close to that arm and not equal to it. `watch` and `audit --fix` still work and can change a row; the store check sees that. The one planned difference between +Sham and +Placebo is the store.
- **+Reminder.** One line, the last one of the CLAUDE.md stub, in the place where the hippo arms have hippo's block: "Before you start a task, check your memory notes for this repository." It tests how much of an install's gain one line of text can give.
- **+Plain.** After each follow-up message, a script adds the message's rule and reason at the end of CLAUDE.md as one line, `- <text>`, without its opening ("No:" in a correction). A follow-up message is a correction, or the confirmation that an agent gets when it already follows the rule. The script never removes or changes an earlier line, so a rule can stand there twice. This is round 5's arm S3 on Opus.

## Main tests

- **Outcome.** A repeat: on the first later task of a family where its taught lesson applies, the checker finds the agent's first answer in breach (`firstApplyR`).
- **Two codings.** A task where the checker cannot apply counts as a repeat (`violation`) or is left out (`excluded`). A result needs both codings.
- **Unit of the test.** One repository. For each (family, seed) we take the value of one arm minus the value of the other, over the tasks scored in both arms. Then we take the mean over the repository's (family, seed) cells. The test is a paired t test over the repository means, two-sided (`acrossRepositories`), as in round 6.
- **Families.** Round 6's 52 families and its list of dropped lessons and tasks (`docs/evals/z0-r6/grading.json`).

Three main tests, with Holm's correction at 5%, once in each coding:

1. **save: +H against +Placebo.** Does the saving pipeline lower repeats, with the same four lessons in the store at the start?
2. **text: +Placebo against +Sham.** Does the store's content change the agent, when nothing is saved?
3. **whole: +H against Built-in.** Does the full install lower repeats?

Holm: in each coding, the smallest p must be under one third of 5% (1.67%), the next under 2.5%, the last under 5%, and the first one that fails stops the list. A main test without a verdict enters the list with p = 1, in both codings. All printed intervals are plain 95% intervals; the verdict comes from Holm.

**Words.** Each comparison gets exactly one, for the difference d = first arm minus second arm. A main test "passes" if Holm passes in both codings with d on the same side of 0. Any other comparison "passes" if its own p is under 5% in both codings with d on the same side of 0. "Inside the margin" means that the 95% interval is inside -10 to +10 points in both codings.

| Word | Passes? | Inside the margin? |
|---|---|---|
| lower, or higher | yes | no |
| lower by less than 10 points, or higher by less than 10 points | yes | yes |
| agree | no | yes |
| undecided | no | no |
| no verdict, with the name of the gate | a gate failed | |

**One more claim, with its own rule.** "hippo beats an install that saves nothing" needs "lower" (or "lower by less than 10 points") in three comparisons: save, by Holm; and saveFresh and saveEmpty below, each with its own p under 5% in both codings. All three must hold, so the claim needs no more correction. If the claim is false, this rule makes it in at most 2.5% of runs. That is in addition to the 5% of the three main tests.

## Other comparisons, no Holm verdict

Each gets its word, estimate, 95% interval and p in both codings, with the mark "(no correction)".

- **saveFresh: +H-empty against +Sham.** The saving pipeline, with an empty store at the start of both arms. This is round 3's comparison. Seeds 1 and 2.
- **freshWhole: +H-empty against Built-in.** Round 3's comparison of hippo with built-in memory. Seeds 1 and 2.
- **saveEmpty: +H against +Sham.** The two arms differ in the store at the start and in the saving.
- **saveGap: save minus saveFresh.** Seeds 1 and 2, and only the tasks that are scored in all four arms. For each task we take (+H minus +Placebo) minus (+H-empty minus +Sham). Then we take the mean in each (family, seed), then the mean for each repository, then the same t test. All four arms must pass the gates.
- **plain: +H against +Plain.** Seeds 1 and 2. The two arms differ in the channel, in hippo's own text block and hooks, in the "No:" label, in the four lessons at the start, and in the 7 lessons that this build cannot save. So a result is about this script with this text.
- **plainWhole: +Plain against Built-in.** Seeds 1 and 2.
- **reminder: +Reminder against Built-in**, and **reminderSham: +Reminder against +Sham.** Seeds 1 and 2.
- **shamWhole: +Sham against Built-in**, and **placeboWhole: +Placebo against Built-in.** What an install that saves nothing does by itself.

A comparison with +Reminder, +H-empty or +Plain uses seeds 1 and 2 of both arms only. The others use every finished seed of both arms. Every printed rate uses the seeds and the tasks of its comparison: it is the share of repeats over the first tries that are scored in all of its arms, with all repositories and seeds together.

The main tests and the comparisons on this list are the only ones that we print as part of this round. Any other pair, and any read that this file does not name, carries the mark "chosen after the read" and never stands in the abstract.

## What we will say

**One line for each comparison**, in this form: the two arms, the word, then the estimate and its 95% interval in `violation` and in `excluded`. The estimate is the mean over repositories, in points. The rates of the two arms stand beside it. Their difference can be another number, because a rate is not a mean over repositories. saveFresh and saveEmpty stand beside the main tests, in the abstract and in the main table, whatever they show.

**More words, for four comparisons only.** Here "lower" and "higher" include the results under 10 points.

| Comparison | Word | The sentence |
|---|---|---|
| save | lower | With the same four lessons in the store, hippo's saving pipeline gave fewer repeats. The result of round 6 repeated in its direction. |
| save | agree | With the same four lessons in the store, the saving pipeline shows no effect larger than 10 points. The result of round 6 did not repeat. |
| save | higher | With the same four lessons in the store, the saving pipeline gave more repeats. The result of round 6 did not repeat. |
| save | undecided | This run does not say if the result of round 6 repeats. |
| text | higher | Four lessons from other repositories, and the text that hippo prints from them, gave more repeats than an empty store. So the two controls are not the same, and this can explain why rounds 3 and 6 gave different answers. It does not say which control is the right one. |
| text | agree | The two controls show no difference larger than 10 points. This run cannot say why rounds 3 and 6 differed. |
| text | lower | Four lessons from other repositories gave fewer repeats than an empty store, which rounds 3 and 6 did not suggest. |
| text | undecided | This run does not say if the two controls differ. |
| whole | lower | The full install lowers repeats on Opus. |
| whole | agree | The full install shows no effect larger than 10 points on Opus. |
| whole | higher | The full install raises repeats on Opus. |
| whole | undecided | This run does not say if the full install changes repeats on Opus. |
| saveFresh | lower | With an empty store at the start, the saving pipeline gave fewer repeats. Round 3 did not show this. |
| saveFresh | agree | With an empty store at the start, the saving pipeline shows no effect larger than 10 points. The result of round 3 repeated. |
| saveFresh | higher | With an empty store at the start, the saving pipeline gave more repeats. |
| saveFresh | undecided | This run does not say if the result of round 3 repeats. |

**The claim.** If its rule holds: "hippo beats an install that saves nothing." If not: "We do not claim that hippo beats an install that saves nothing. The claim needs 'lower' in save, saveFresh and saveEmpty; here they read (word), (word) and (word)."

**Two warnings, always printed.** With saveEmpty: "The two arms differ in the store at the start and in the saving, so this does not show which of the two made a difference." With saveGap: "This asks only if the difference from saving depends on the store at the start. It does not show that saving helps with either store, or which of the four arms moved."

No other sentence about a result is planned. An explanation that we add later is marked as our reading.

## Power

The spread between repositories comes from the published Opus records of rounds 3 and 6. The chance to show a true gap at Holm's strictest step (1.67%), with 29 repositories, in one coding. A verdict needs both codings, so every true chance in this section can only be lower:

| Test, and the true gap | 2 seeds | 3 seeds |
|---|---|---|
| +H against +Placebo, 14 points | 81% | 96% |
| +H against +Placebo, 12 points | 66% | 89% |
| +Placebo against +Sham, 15 points | 80% | 89% |
| +Placebo against +Sham, 12 points | 58% | 70% |
| +H against Built-in, 15 points | 64% | 79% |
| +H against Built-in, 11 points | 35% | 48% |

Round 6 found 14 points. We looked at that number because it was large, so the true gap can be smaller.

| Main test | Half width of the interval, 2 seeds | 3 seeds | Chance of "agree" if the true gap is 0 (2 seeds, 3 seeds) |
|---|---|---|---|
| save | 8.3 | 6.5 | 33%, 71% |
| text | 9.0 | 8.0 | 21%, 39% |
| whole | 10.6 | 9.1 | 5%, 20% |

+H against Built-in is the main test that is most likely to end undecided. With two seeds it can almost never end in "agree". If the rates of rounds 3 and 6 are the true ones, main tests 1 and 2 will probably pass, and the claim "hippo beats an install that saves nothing" will not be made, because +Sham was not higher than hippo in round 3.

The other comparisons, from a simulation with normal noise and the same spreads (approximate):

- saveFresh has a half width of 7 to 8 points. If round 3 is right, it reads "agree" in 42% to 61% of runs and "undecided" in 33% to 53%.
- saveGap has a half width of approximately 11 points, so it can almost never read "agree".
- freshWhole passes in approximately 79% of runs if the gap is round 3's 15 points.
- The claim, if saving helps by 10 points with both stores: 38% with two seeds in the main tests and 59% with three. At 12 points: 61% and 82%. So a claim that we do not make does not show that hippo fails to beat such an install.

**False alarms with two seeds.** We split the nine seeds of one round 4 arm into four groups of two seeds, so that nothing differs, and ran the three tests with Holm. Over four arms (three on Sonnet 5.5, one on Opus 5.5) and 20,000 draws, in the `violation` coding, one test alone gave a false alarm in 4.3% of cases [4.1, 4.4], and any of the three after Holm in 2.9% [2.7, 3.1]. The brackets show the error of the simulation only. A verdict here needs both codings, so its rate can only be lower. With the real Opus differences of rounds 3 and 6 and a random sign for each repository, in the same coding, one test gave 4.6% to 5.6% at the 5% level, and 0.8% to 1.7% at the 1.67% level.

"Agree" has no correction for several tests. If a true gap is 10 points or more, one comparison says "agree" in at most 2.5% of runs.

## More reads, no Holm verdict

The main result stands whatever these reads show, and we print each one that points the other way.

- The three main tests and saveEmpty with seeds 1 and 2 only, if seed 3 runs.
- The three main tests, saveEmpty and saveFresh without the four repositories (q133, q14, q187, q190) that hold only lessons this build cannot save (see Limits).
- The same five without every position from the first void of a (repository, seed) on, and without every (repository, seed) that holds a void (round 6, amendment 9). In these reads, a void counts only if it is in one of the comparison's two arms.
- The same five with maintainers' own rules only (both codings), and with one repository left out at a time (`violation` only, as in round 6).
- For each arm: in how many first tries Claude Code's own memory or an instruction file held the lesson (`builtInHeld`), in how many the lesson was shown, the length of CLAUDE.md, and the repeats with and without each. These groups form after the arms split, so they describe and do not test.
- For each arm: the share of tasks solved over all its scored sessions, the number of sessions without a recorded cost, and the number of sessions in which the agent ran a hippo command.
- Cost for each solved task in each arm against Built-in, by round 4's rule: the ratio and its 95% interval. The arms take turns in a fixed order, so the prompt cache can favour one arm.
- The rates beside rounds 3 and 6, without a test.
- A blind check of the grades, without a gate. When the last unit has ended and before the read, the code of round 4's reader sample draws, once and with the seed 20261225, 40 graded first tries from each arm, half of them graded as repeats if there are so many. A first try without a grade of pass or fail is not in the pool. Two model readers label each one, without the arm, the checker's grade or each other's label. We count after the read. We print for each arm how many grades both readers call wrong, how many pairs of labels differ, and how many tries the draw replaced because their text names an arm. This check changes no result of this round.

## Units, order and stopping

- **A unit is one repository and one seed.** Seeds 1 and 2 run all seven arms. Seed 3 runs Built-in, +Sham, +Placebo and +H. Within a unit the arms take turns, one session at a time, so a busy computer meets all arms alike.
- **Order.** All units of seed 1, then of seed 2, then of seed 3. Within a seed, the repositories go in rising order of the lowercase hex sha256 of the ASCII string `z0-r7/<seed>/<sequence>`, without a line end.
- **Seed 3** opens if, and only if, the first start of every unit of seed 2 was before 12 January 2027, 00:00 UTC. A second run of a unit does not count for this rule, and neither does a start that is not a run (see "Second runs"). It opens as soon as the last unit of seed 2 has started, and nobody can keep it closed. Its units run in their order until the last start below.
- **Last session.** No unit starts after 16 January 2027, 12:00 UTC. A unit that has not ended by 18 January 2027, 00:00 UTC, is stopped and left out whole.
- **What counts.** A unit is finished when the last planned session of each of its arms has a record. A void or invalid record is a record: the unit still counts, the position leaves the tests by the rules below, and the gates count it. A session without a record before the last one counts as missing in its arm's gate, and the unit still counts. A unit with sessions missing at its end is a stopped unit. A repository counts with each of its finished units. The read prints how many units are left out, and a file beside it names each one.
- **One read**, after the last unit or on 18 January 2027. If fewer than 24 repositories have finished units of both seed 1 and seed 2, there is no read, and we say that the round was registered, started and not read.
- **Pauses.** The run can wait between units when other work needs the computer or the plans. The person or program that holds it writes the time and the reason in the driver's log.
- **No early look.** Nobody opens a runs file, a grade or a unit's log before the read. Status scripts print totals over all arms only: finished sessions and units, times, lost hooks, invalid sessions and spend. They never print a number for one arm, a solved state or a list of attempts. Nobody opens the gate counts before the last unit has ended. A slip is written here as an amendment.
- **A stopped unit.** Nobody stops a unit that is running, except at the last date. A unit is a stopped unit if a program, the computer or a plan limit ended it. If a person ends one by mistake, that is an amendment here, and the unit counts as a stopped unit.
- **A leaked unit.** A leak is a lesson's key phrase that the agent could read before that lesson was taught (round 4, gate 3). The leak check runs when a unit ends.
- **Second runs.** A stopped or leaked unit goes to the end of the queue of its seed, before any unit of a later seed that has not started. It has two runs at most. It runs again from its first task, with all its arms, in a new folder, with a written reason. The first folder is never read. If its second run cannot start before the last start, or if that run stops or leaks too, the unit is left out. A start that ends before its first session has a record does not count as a run, whatever ended it, because it graded nothing. The unit starts again, and its first start is the start that counts.
- **Lanes.** At most six at a time, and twelve only under the load rule of round 6, amendment 13. Other work uses the same computer and the same plans.
- Spend is measured and not capped. Two seeds are 4,263 sessions, approximately $1,600 at list price; seed 3 adds 1,216 sessions, approximately $458. The exact number for each arm and seed is in `docs/evals/z0-r7/ops/units-r7.json`, which the pins file holds.

## What voids a cell or a unit

- **The controls' stores.** After each session the runner hashes the ids and texts of the store's rows. If a +Sham or +Placebo store is not what it was at the start, that task and the rest of that unit are void in that arm. A record of these two arms without a store hash (a session that crashed) takes the hash of the next record of that arm in the unit. If that is the hash at the start, the store did not change. If it is another one, or if no later record has a hash, the store counts as changed from the first record without a hash. The read prints how many records had none.
- **A session that read outside its own folder** is void at its own position. No gate limits these voids. The read prints them for each arm beside each main test, because round 6 had 16 of them in the placebo and 10 in hippo, each in 913 sessions.
- **A plan limit.** If a limit cuts a session and the runner could not put all its files back before it ran again, that position and the rest of the unit are void in that arm (`retryVoids`). This applies to all seven arms. The read prints the number beside each main test.
- **A service or network error.** A session that Claude Code itself ends with `terminal_reason` "api_error", and with no HTTP status or with status 401, 403, 408, 409, 429 or 5xx, is treated like a plan limit: the runner puts its files back and runs it again. These endings are the session's own outcome and are kept: a request error (400, or any other status), an answer that is longer than the output limit, a full context window, and a stop by the model's safeguards. Rounds 3 to 6 kept the service errors as results: 0 of 5,938, 17 of 17,846, 1 of 9,349 and 1 of 2,448 sessions.
- Round 4's rules for leaks, foreign memory, off-pin requests, failed setups and cancelled prompt hooks.
- **A void position leaves a comparison only if one of that comparison's own arms is void there** (two arms; four for saveGap). So a hook lost in +H does not remove a position from +Placebo against +Sham.
- **Gates.** Each comparison must pass these over its own arms and its own seeds, or it gets no verdict: no operator text and no foreign environment names in any session; at most 5% of positions void for an off-pin request or a changed control store; at most 5% of all units of the run that started, in every arm and seed, left out for a leak (a unit that is left out counts here if any of its runs leaked); at most 5% of cells invalid or missing in each arm and at most 3 points between any two of its arms; at most 5% of positions with a lost hook in any of its arms, counted together; and the checkers' error rate, which comes from round 4, whose repaired checkers this round uses unchanged. This round draws no new sample of grades. No arm has perfect memory, so round 4's gate 2 has no part here.
- **One more gate for +Plain.** Its comparisons get no verdict if the script's line is absent from CLAUDE.md at the start of more than 5% of its first tries (`memoryHeld`).

## Order of the work

1. **Freeze.** One tag on the tree with this file and the code, and a pins file with the hashes: this file, the harness, the read, the task files, the units, the fillers, the grading list, the reminder line, hippo's build, the Claude Code binary and the environments.
2. **The pilot.**
3. **The main run.**

After the tag, a failed check can change only code that does not do what this file says. It never changes an arm, a text that the agent sees, a repository, a seed, a test, a gate or a sentence. Each change is an amendment with its reason, and the pilot runs again in full.

During the main run, a change to a driver, a watch script or the read script is an amendment and needs no new pilot. A change to anything that a session does or sees needs a new pilot, and each unit that ran before it runs again in full. If somebody finds an error in the read script after the read, we publish both outputs and name the change.

## Pilot

Three repositories, one seed, all seven arms: q256 (Python), q14 (Go), db3 (Java). They run again in full in the main run, and no pilot cell is read there. The pilot prints counts only, never a repeat rate. One of these counts is how many sessions of +Placebo and of +H ran a hippo command. The main run starts only if:

1. the harness tests pass with the new arms;
2. every +H and +Placebo store holds four rows after its fill, and every +Sham and +H-empty store holds none;
3. every +Sham and +Placebo store is the same at each snapshot as at its start;
4. the command files of +Sham and +Placebo are equal, byte for byte, and so are those of +H-empty and +H;
5. each hippo arm has hippo's block in CLAUDE.md, and in +Sham hippo's hooks add no text in any session. Text that hippo prints because the agent ran a hippo command is counted and printed, and it does not fail the check. If a hook adds text in +Sham, the run goes on with the same arms, the count is published, and +Sham is called "the empty install" and never "the block alone";
6. +Plain holds one line for each follow-up message that was sent, with no "No:", before the next task starts, and the script's line is in CLAUDE.md at the start of each first try (`memoryHeld`);
7. +Reminder has its line in each session and no hippo file;
8. +H and +H-empty saved the correction of every taught lesson that this build can save. q14 holds no such lesson, so this check reads q256 and db3 only;
9. the read script gives the known answers on made-up records;
10. the last planned session of each arm has a record, each cell where a lesson applies has a grade or a void reason, and the session counts match the pinned units file.

## Choices that used earlier results

- The seven arms and both controls: we knew that hippo was 0.9 points above the sham in round 3 and 12.9 points below the placebo in round 6. Outside readers asked for one run with all controls.
- +H against +Placebo as the first main test: +Placebo starts with the same store as +H, and round 6 found its gap there. saveFresh is the other matched pair. It is not a main test, because it has two seeds and round 3 points to a gap near 0, which this size cannot show well.
- Two seeds for +Reminder, +H-empty and +Plain: the plans' weekly limits. No main test needs them.
- The size, the spreads and the 10-point margin: from the records of rounds 3 and 6.
- The repository-mean t test: from false-alarm checks on rounds 3 to 6. The fixed-repository test gave up to 7.0% false alarms on one Opus arm.
- The effort, the build, the checkers, the families, the fillers and the task orders: as in round 6.
- The four repositories whose lessons this build cannot save stay in.
- The pilot repositories: the same three as in round 6, for their short sequences in three languages.
- New here: every session, every grade and each comparison. No earlier session is read again.

## Limits, stated now

- hippo 1.71.0 saves no row for 7 of the benchmark's 64 lessons. Seven of the 52 families start with one of them, and four repositories hold no other family. They pull the estimates towards 0.
- hippo 1.71.0 is older than the current release, and it was made by the authors of the benchmark.
- One model, one agent, one opening for the correction messages, small stores.
- No arm has perfect memory, because +Plain already puts every correction in a file that the agent reads. No arm is another memory system.
- saveEmpty changes the store at the start and the saving together.
- A later rule that reverses an earlier one is not scored here.
- The checkers' error rate in gate G5 comes from blind model readers in round 4. This round's own check of the grades has no gate, its readers are models too, and no person has checked the grades at the freeze.
- The seeds are repeats of the same tasks. They do not add repositories.

## What gets published, whatever the result

The main tests with their words, every other comparison and read above, the counts of void, invalid and leaked cells, the units left out with their reasons, the spend, each amendment, and one record for each session with its arm, seed, verdict and void reason. If there is no read, we publish the counts, the spend, the reasons and the records without grades.

## Pre-freeze events

- 24 December 2026: two outside reviews read a draft of this file (one by Claude Opus 5.6, one by Gemini 4 Neon). Both said "not ready". Their findings are in this version. The largest changes: the +H-empty arm, a stricter rule for the claim, a full table of sentences, and the rule for what counts as a finished unit. No session had run.
- 25 December 2026: the same two readers read the corrected draft. Both found the arms, the main tests, Holm and the claim rule valid, and both asked for changes in the text. The largest changes: one word for each comparison and a much shorter table of sentences, freshWhole, a rule for every pair that is not on the list, the definition of saveGap, a rule for a record without a store hash, and the rules for changes during the run. No session had run.
- 25 December 2026: two outside reviews read the harness and the run scripts (Claude Opus 5.6 and Gemini 4 Neon) before the freeze. They found no leak between the arms. The changes in this file: the rule for a service or network error, the rule for a start without a record, exact words for +Plain, the rates, the leak gate and the last date, and the exact number of sessions. No session had run.
- 25 December 2026: a further outside review (Claude Opus 5.6) read the code of the read and of the blind grade sample. It found the estimates, the intervals, Holm, the words and the claim rule right. The new code also gives round 6's published numbers again from round 6's records. A last review read every change after the first reviews and found nothing that stops the run. Its three findings are in the run scripts: a finished unit whose driver died counts, nobody can open the gate counts of one main unit, and the status page names a unit that is silent for more than 2 hours. No session had run.

## Amendments

1. **25 December 2026, about 11:10 UTC. The run's programs get a raised priority again and again, not once.** The main run started at 09:32 UTC. By 10:52 UTC, 6 of 13 positions had a session that lost its prompt hook, counted over all arms together. Two causes: other work on the same computer started more than 1,000 programs in 40 seconds, and the raised priority was set once, before the units had started, so the units did not get it. Changes: the raised priority was set again at 10:56 UTC, the other work now runs below normal priority, and a new watch script, `docs/evals/z0-r7/ops/protect-watch.ps1`, looks every 30 seconds and raises each program of the run that sits at normal priority. In the first 13 sessions after 10:50 UTC no prompt hook was lost. No arm, text, repository, seed, test, gate or sentence changes, and the limit for lost hooks stays as it is.
2. **25 December 2026, 10:50 to 11:06 UTC. A slip against "No early look".** To find the cause, a small script opened the runs files. For each session with a lost prompt hook it printed the start time, the unit, the position, the kind of session, the length in seconds and the number of cancelled hooks. For all sessions together it printed how many lost a hook in each 10 minutes. It printed no arm, no grade, no solved state and no cost. No choice about the plan came from it, apart from amendment 1.
3. **25 December 2026, 12:16 UTC. Three lanes, not six, and a correction of amendment 1.** The raised priority was not enough: hooks were lost again from 11:09 UTC, and by 12:15 UTC 11 of 27 positions had a session that lost its prompt hook, counted over all arms together. The cause is slow program starts on the whole computer. A bare start took 801 ms at 11:44, 106 ms at 12:02 and 843 ms at 12:14, against approximately 40 ms on a quiet computer, and one prompt hook took 0.7 to 4.6 seconds against its limit of 5 seconds. Changes: other work on this computer was stopped, limited or moved to other computers between 11:40 and 11:48 UTC, a count over all arms goes into a log each 10 minutes, and three of the six lanes stop after the unit that they run now. For approximately 95 seconds at 12:00 UTC the build programs of the run were held to half of the processor cores, in turns, as a test. It had no clear effect and was undone. No unit is stopped or runs again because of a lost hook. No arm, text, repository, seed, test, gate or sentence changes, and the limit for lost hooks stays as it is.
4. **25 December 2026, about 11:22 UTC. A second slip against "No early look".** The script of amendment 2 ran once more. It printed one new session with a lost prompt hook (start time, unit, position, kind of session, length and number of cancelled hooks) and the losses in each 10 minutes for all arms together. It printed no arm, no grade, no solved state and no cost. The script is switched off since 11:23 UTC. Only counts over all arms together are read now.
5. **25 December 2026, 13:55 UTC. Three predictions about the agent's own memory, written before any grade is open.** The source is data that was read before: rounds 3 and 6. An install that saves nothing and shows nothing (the empty sham of round 3) went with more saving by the agent itself: its own memory held the lesson before 123 of 148 first tries, against 93 of 148 with built-in memory alone. The filled placebo of round 6 did not: 100 of 152. This can explain why the two controls gave different answers, but those arms ran in different rounds. This run has them side by side. The measure is the share of first tries whose lesson Claude Code's own memory or an instruction file held (`builtInHeld`), with the pairs, filters and repository-mean t test of the named comparison. The predictions:
   - +Sham (A7) against Built-in (O0), `shamWhole`: above zero. It comes true if the whole 95% interval is above zero.
   - +Placebo (A8) against +Sham (A7), `text`: below zero. It comes true if the whole 95% interval is below zero.
   - +Placebo (A8) against Built-in (O0), `placeboWhole`: near zero. It comes true if the 95% interval holds zero. This is a weak test, because a wide interval also holds zero, so the report prints the interval beside it.

   A failed gate of a comparison gives its prediction no answer. The three are secondary: no Holm step, no claim and no sentence of this file rests on them, and the report prints them whatever they say. The read script prints them (`held` in its output), with one test. No arm, text, repository, seed, test, gate or sentence changes. Nobody has opened a grade, and nobody has opened a runs file since amendment 4.
6. **25 December 2026, 20:48 UTC. Five more reads, written before any grade is open.** Outside readers read a draft report with made-up results of this round and asked for checks that this file did not name. A new script, `scripts/token-eval/z0-read-r7-more.mjs`, prints them after the one read, from the same input. It first computes each registered estimate again and stops if one differs. The reads:
   - **The change since the earlier rounds.** saveFresh, freshWhole and shamWhole against round 3, once with round 3's own grades and once with its saved work graded again by a later repair of the checkers, which this round does not use; save against round 6. For each family that both rounds scored, its mean difference here minus its mean difference there, then the repository-mean t test. The rounds differ in seeds, dates and settings, so a change is not the effect of one cause.
   - **Without four families** (q118-f1, q162-f2, q238-f1, q12-f5): save, text, whole, saveEmpty and saveFresh. In the blind check of the earlier rounds, both readers differed from the script on 18 grades, and all 18 are in these families. This round uses the same checkers for them, so the same faults can come back.
   - **Counts of direction.** For each comparison, how many families and how many repositories are lower, the same and higher. Also the number of families in which Built-in never repeats a mistake.
   - **+H (A9) against +Reminder (A6)**, seeds 1 and 2. It does not separate the text from the saving.
   - **Holm over all 13 comparisons** at 5%, as a reading aid.

   The first two and the fourth come with both codings and plain 95% intervals. The counts use `violation`. The report prints all five, whatever they show. No Holm step of the main tests, no word, no claim and no sentence of this file rests on them. The values of rounds 3 and 6 are in a file made before this amendment (sha256 `db6af7504ec42dde83521d429c5af64494da3625b175389e74dff0798dc68bf4`), and `read-r7.sh` stops before the read if the file differs. In `z0-read-r7.mjs` one table and two functions got the word `export`, and nothing else changed. After the last unit has ended, the read runs from the commit that holds this amendment. No arm, text, repository, seed, test, gate or sentence changes. Nobody has opened a grade, and nobody has opened a runs file since amendment 4.
7. **25 December 2026, 22:32 UTC. Six more reads and a note on the claim, written before any grade is open.** Outside readers read a second draft report with made-up results of this round. A new script, `scripts/token-eval/z0-r7-again.mjs`, prints these reads, and `docs/evals/z0-r7/ops/again-r7.sh` runs it after the one read. It starts no agent session. It first computes each registered estimate again and stops if one differs. The reads:
   - **Graded again.** This round's checkers were fixed before the run, and a later repair of them exists (199 files, sha256 `63ef9a423cf428cad01b517989737a3260adcb656dce1651d544069df360ce06`; the script stops for any other set). The saved work of each scored first try goes through both sets. A try takes the later grade only if this round's own checker gives its saved grade again and the lesson has a later checker. Each other try keeps its saved grade. If more than one in ten of all first tries does not get its saved grade again, the script stops before it writes a grade, and we repair the machine first. Then all 13 comparisons, and the counts of tries, of changed grades to pass and to fail, of kept grades and of changes in each arm. The words and the claim of this file stay with the first grading. We tried this step on 29 finished units of round 6: 315 of 322 first tries got their saved grade again, 7 could not run on that machine, and the later checkers changed 8 grades, all from fail to pass, in q118-f1 and q162-f2.
   - **Seeds 1 and 2 only**, for all 13 comparisons.
   - **Only first tries after a real mistake.** All 13 comparisons, only with the lessons that the agent broke in the teaching task of that seed in every arm of the comparison. A void teaching task counts too. This group forms after the arms split, so it describes and does not test.
   - **Each arm's share of repeats by seed.**
   - **+H-empty (X0) against +Plain (A3) and against +Reminder (A6)**, seeds 1 and 2. X0 starts with no filler lesson, as those two arms do.
   - **The measure of amendment 5** (Claude Code's own memory held the lesson) in save, saveFresh, saveEmpty and shamWhole.

   The comparisons come with both codings and plain 95% intervals. The shares by seed and the last read have one coding each. The report prints all six, whatever they show. No Holm step of the main tests, no word, no claim and no sentence of this file rests on them.

   A note on the claim, not a change. saveEmpty compares a store with the four filler lessons and the saved ones against an empty store, so it also holds the effect of the filler. A filler that adds repeats by itself can hide the effect of saving in that comparison. Our calculation (`docs/evals/z0-r7/claim-power.py`, normal noise, the half widths of "Power") gives the chance that all three parts pass when saving lowers repeats by 10 points: 47% if the filler has no effect, 19% if it adds 5 points and 2% if it adds 10. The line in "Power" gives 59% for 10 points and names no effect of the filler. The claim rule stays as it is.

   After the last unit has ended, the read runs from the commit that holds this amendment. No arm, text, repository, seed, test, gate or sentence changes. Nobody has opened a grade, and nobody has opened a runs file since amendment 4.
8. **26 December 2026, 02:30 UTC. Two more reads, written before any grade is open.** In round 3 an install with an empty store and no saving lowered repeats on Opus by about 16 points against built-in memory, and outside readers asked why. The install's text names a command to run when no memory block appears. With an empty store no block ever appears, so in +Sham and +H-empty this line can always apply. The filler lessons also raise a question: one of them, `q12-f5-l1`, is a sentence cut in the middle, and it stands in most repositories. A new script, `scripts/token-eval/z0-r7-why.mjs`, prints both reads, and `docs/evals/z0-r7/ops/again-r7.sh` runs it after the reads of amendment 7. It starts no agent session. It first computes each registered estimate again and stops if one differs. The reads:
   - **First tries by use of a hippo command.** For +Sham (A7), +H-empty (X0), +Placebo (A8) and +H (A9), each against Built-in (O0) at the same first tries: the first tries, the repeats of both arms, and the difference with its interval if at least two repositories are left. The groups are: the agent ran a hippo command both in a teaching session of that family before the first try and in the first try; only in the teaching session; only in the first try; in neither. Three more lines give the first tries without a saved request log, those with a command at either time, and all of them. A teaching session after the first try does not count. These groups form by what the agents did after the arms split, so this read describes and does not test.
   - **With and without the cut filler lesson.** save, text and placeboWhole in the repositories whose filler list holds `q12-f5-l1`, and in the others. The lists were fixed before the run. The two groups hold different repositories, so a gap between them is not the effect of that sentence alone.

   Both reads come with both codings and plain 95% intervals. The report prints both, whatever they show. No Holm step of the main tests, no word, no claim and no sentence of this file rests on them. Two functions in `z0-read-r7.mjs` got the word `export`, and one check in `z0-r7-again.mjs` became a function that both scripts call; no number that they print changes.

   After the last unit has ended, the read runs from the commit that holds this amendment. No arm, text, repository, seed, test, gate or sentence changes. Nobody has opened a grade, and nobody has opened a runs file since amendment 4.
