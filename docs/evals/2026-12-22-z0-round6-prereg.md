# Z0 round 6 (paper: Experiment 4): does the saving step cause hippo's gain on Opus? Pre-registration

> Public copy of 23 December 2026, before the registered read. The text above "Amendments" is as frozen on 22 December; amendments 1 to 15 follow it. sha256 of the private original: `8a8b8be953bb51ad8f24df1cbb19333f2c2aa239892a53ba07b09bb1030cc8e6`. The only cut is marked "[withheld: ...]". The tag `z0-r6-freeze-1` (commit `0f8b2ddd659d13015a993b72987e4e2601edd501`) and the test code are not public yet.

Status: frozen on 22 December 2026 at tag `z0-r6-freeze-1`. No session ran before the freeze, except the live check of the binary named under Pre-freeze events.
Approval: the founder approved the plan and its three default picks on 22 December 2026 (two outside reviews; [withheld: two file names]).
Base: `docs/evals/2026-11-10-z0-round4-prereg.md` with its amendments (on branch `exp/r5`), for every rule this file does not change (grading, leaks, voids, the two codings).

## Question

In round 3 (paper: Experiment 1), Opus with hippo repeated 11.6 in 100 first tries, and Opus with built-in memory 26.5. The sham control, which had hippo's text and commands but never saved, repeated 10.7. So round 3 cannot say that saving the corrections causes the gain. Its sham store was empty, and an empty store prints a text that sends the agent to look elsewhere. A user with some use of hippo never sees that text.

Round 6 repeats the comparison with a control whose store is not empty.

**The claim under test is about hippo's saving pipeline as a whole**: the capture hooks, the session-end `sleep` (which also learns from recent commits and imports Claude Code's own memory notes), the agent's own `hippo remember` calls, and what the later sessions then show. Round 6 does not split these.

## Arms

| Arm | Claude Code's own memory | hippo | Seeds |
|---|---|---|---|
| O2 (+H) | on | four filler lessons, saving on | 3 |
| O5 (+Placebo) | on | the same four filler lessons, saving off | 3 |
| O3 (+H, memory off) | off | as O2 | 1 |
| O4 (+Placebo, memory off) | off | as O5 | 1 |

- **Fixed settings.** Model `claude-opus-5-5` for the session and its subagents; effort `medium`; Claude Code 2.1.288 (round 3's own binary); hippo 1.71.0 from tag `z0-r4-freeze-9` (`de7ae9797`), whose compiled files are the same as round 3's (dist hash `97ba0e9b48a2...` in both). Round 3 set no effort, but all 49,300 `/v1/messages` requests in its 6,444 request logs carried `claude-opus-5-5` and effort `medium`, so naming the effort changes no request. Three things differ from round 3 and are the same in both arms of a pair: a .NET build library (Avalonia) sends no usage data, the request log's proxy holds its connections in another way, and the runner stops processes that a finished task left behind.
- **Fillers.** Each repository gets four lessons from other repositories of the benchmark, in languages other than the repository's own, with no shared topic and no key-phrase match in either direction (`scripts/token-eval/z0-r6-fillers.json`, chosen by a fixed rule before any run). After hippo's setup and before the first task, the runner saves them in both arms of a pair with the real `hippo capture`, from a transcript of four correction messages. The run stops if the store does not then hold exactly four rows.
- **Saving off.** As in round 3's sham, hippo's capture hooks are removed and its saving commands (`remember`, `capture`, `learn`, `outcome`) do nothing and exit 0. A store with rows can also change in other ways, and hippo can print text that was saved outside those rows. So in +Placebo every other command that saves, changes or removes stored text does nothing too: `supersede`, `sleep`, `dedup`, `forget`, `invalidate`, `reject`, `unreject`, `resolve`, `refine`, `import`, `promote`, `share`, `sync`, `decide`, `incident`, `process`, `policy`, `skill`, `brief`, `note`, `predict`, `snapshot`, `session`, `handoff`, `wm`, `goal` and `card`. The start text, the prompt text, the instruction block and the reading commands (`context`, `recall`, `explain`, `inspect`, `status` and others) are the same as in +H.
- **Memory off.** `autoMemoryEnabled: false`, as round 3's no-memory arms. The agent's edits to instruction files are dropped after each task, and hippo's own instruction block stays, in both arms.
- **Messages.** The correction messages are round 3's and keep the "No:" opening. So the saving off is the one planned change between the arms of a pair.
- **Inputs.** Round 4's 29 repositories, tasks, repaired checkers and one Python environment for each task (`sha256:tasks` in the pins file). Each (repository, seed) stops after the last first try of a taught lesson (`cutAtLastFirstApply`, round 5's rule).

## The primary test

- **Outcome.** A repeat: on the first later task of a family where its taught lesson applies, the checker finds the agent's first answer in breach (`firstApplyR`). So each (family, seed) gives one first try, at most 156 for each memory-on arm. The new rules of the reversal families run, and they are not in the primary.
- **Two codings.** A task where the checker cannot apply counts as a repeat (`violation`) or is left out (`excluded`). A result needs both codings.
- **Unit.** One repository. For each (family, seed) we take the +H value minus the +Placebo value over the tasks scored in both arms, then the mean over the repository's (family, seed) cells. The test is a paired t test over the repository means, two-sided at 5% (`acrossRepositories`).
- **Families.** The 52 families read in rounds 4 and 5, with round 4's list of dropped lessons and tasks (`docs/evals/z0-r6/grading.json`, a copy of round 4's).

**O2 against O5 is the one primary test.** Its three possible results, for the 95% interval of +H minus +Placebo:

1. **The interval is below 0.** "Saving the user's corrections lowered repeats by <d> points on Opus, beyond built-in memory and hippo's own text."
2. **The interval is inside -10 to +10 points and holds 0.** "On Opus, with built-in memory on, the saving step adds no gain larger than 10 points."
3. **All else.** "Undecided", with the interval. If the interval is above 0, we report that the saving step raised repeats.

**Power.** The chance of each result depends on the spread between repositories, and round 3 gives two values for it: a standard deviation of 0.16 for +H against its sham, and 0.24 for +H against built-in memory. We expect the first, because both arms here also differ in saving alone. A simulation of 40,000 runs with 29 repositories gives:

| True gap (repeats saved) | Result 1, spread 0.16 | Result 2, spread 0.16 | Result 1, spread 0.24 | Result 2, spread 0.24 |
|---|---|---|---|---|
| 0 points | 2% | 80% | 3% | 18% |
| 5 points | 37% | 36% | 19% | 10% |
| 10 points | 90% | 2% | 58% | 2% |
| 15 points | 100% | 0% | 90% | 0% |

The rest is result 3. If round 3's estimate (1 point) is right and the spread is 0.16, result 2 is the likely end. With the wide spread and no true gap, the likely end is "undecided".

## Secondary reads, no verdict

- O3 against O4, the same test and the same three results (for built-in memory off), marked as one seed and secondary.
- The memory-on pair with the fixed-repository t test that rounds 3 to 5 used. That test needs two seeds, so it cannot read the memory-off pair.
- Maintainers' own rules only, in both codings. One repository left out at a time, in the violation coding.
- For each arm: in how many first tries Claude Code's own memory or an instruction file held the lesson (`builtInHeld`), and in how many the lesson was shown; the repeats with and without each. These groups form after the arms split, so they describe and do not test.
- The primary with round 3's own family list (53 families, `grading-round3.json`), and without the seven families whose first lesson this build cannot save (45 families in 25 repositories, `grading-saved.json`; see Limits).
- +Placebo here beside round 3's published rates for the sham (0.107) and +H (0.116), without a test, as the checkers, environments and dates differ.

## What voids a cell or a seed

- **The control's store.** After each session the runner hashes the ids and texts of the store's rows. If a +Placebo store is not its fill, that task and the rest of that (repository, seed) are void in the pair (`storeVoids`).
- Round 4's rules for leaks, foreign memory, off-pin requests, failed setups and cancelled prompt hooks (the drop list from `z0-hookhold.mjs`).
- **Gates.** Each pair must pass round 4's gates, or it gets no verdict: G1 (no operator text, no foreign environment names, and at most 5% of positions void for an off-pin request or a changed control store), G3 (at most 5% of seeds leaked), G4 (at most 5% of cells invalid or missing in each arm, at most 3 points between the arms, at most 5% of positions with a lost hook) and G5 (the checkers' error rate). G5 comes from round 4, whose repaired checkers we use unchanged; round 6 draws no new sample. Round 6 has no perfect-memory arm, so there is no G2.
- Each pair is read on its own, with its own drop list (`read-r6.sh`). A lost memory-off cell never drops a memory-on position.
- An operator never resumes a stopped unit. A unit is one repository with the arms and seeds of one pair. It runs again from its first task, with all its seeds, in a new folder, and the stopped folder is never read.

## Pilot

Three repositories, one seed, all four arms: q256 (Python), q14 (Go), db3 (Java). They run again in full in the main run, and no pilot cell is read there. The pilot prints counts only, never a repeat rate. The run starts only if:

1. the harness tests pass with the new arms (30 tests of round 4's read script and driver fail on this PC with the unchanged tag too; round 6 uses neither);
2. every store holds four rows after its fill;
3. every +Placebo store equals its fill after every session;
4. +H saved the correction of every taught lesson that this build can save (see Limits);
5. in each pair, the share of sessions in which the agent ran a hippo command is not more than 10 points higher in +Placebo than in +H;
6. every planned cell has a record and, where a lesson applies, a grade.

If a check fails, we fix the harness, write the change here, and run the pilot again.

## Order and stopping

1. Freeze: one tag on the tree with this file, and a pins file with the hashes of the build, tasks, prices and launcher. Copies of the launcher, driver, read wrapper, pilot check and unit list are in `docs/evals/z0-r6/ops/`.
2. The pilot.
3. The main run: every memory-on unit, then every memory-off unit, in at most three lanes, on subscription tokens. Recorded spend is measured, not capped; the plan expects about $740 at list price.
4. **One read**, after the last cell ends or on 12 January 2027, whichever is first. A unit that has not ended by then is left out whole, and the read names it. The read script stops if fewer than 24 of 29 repositories are complete in the memory-on pair. Then there is no read before the paper's deadline, and the paper says that the experiment is registered, started and not read. Until the read, status checks print counts and times only.

The read is `scripts/token-eval/z0-read-r6.mjs`, frozen with this file. On round 3's published records, its fixed-repository test gives round 3's published numbers for three pairs (+H against sham +0.009 [-0.052, 0.070]; +H against built-in -0.149 [-0.243, -0.055]; sham against built-in -0.158 [-0.256, -0.059]). The primary test of this file gives +0.006 [-0.056, 0.068], -0.146 [-0.240, -0.053] and -0.152 [-0.234, -0.071] on the same records.

## Choices that used earlier results

- The whole design: we chose it on 22 December after we knew the results of rounds 3, 4 and 5 and three simulated paper reviews.
- The build (1.71.0): the one that round 3 tested. It is older than the current release.
- Four fillers: the smallest store that never prints the empty-store text. A free test of all 29 repositories, with only a repository's own lessons and its fillers in the store, showed that the fillers push no lesson out of the start or prompt text.
- The margin of 10 points: about two thirds of round 3's gain over built-in memory (14.9 points).
- The family list: round 4's, because its repaired checkers changed the verdict on two lessons of q12-f1.
- The pilot repositories: short sequences in three languages.

## Limits, stated now

- hippo 1.71.0 saves no row for 7 of the benchmark's 64 lessons, even with the "No:" opening, and splits 6 into two or three rows (free test, 22 December). Seven of the 52 families start with one of these lessons, and four repositories (q133, q14, q187, q190) hold no other family. They stay in the primary, where they pull the estimate towards 0. A secondary read leaves them out.
- The store check reads the ids and texts of the lesson rows. It does not see other saved text, so the commands that save such text do nothing in +Placebo. Two that remain can still change a row, `watch` and `audit --fix`; the store check sees that.
- hippo's builds up to this one were made by the authors of the benchmark.
- One model, one agent, one opening for the correction messages.
- The control is hippo without saving. It is not a test against another memory system.

## What gets published, whatever the result

The primary with its result sentence, the memory-off pair, every secondary read above, the counts of void, invalid and leaked cells, the spend, and each amendment.

## Pre-freeze events

- 22 December 2026: two outside reviews of this file and the code. They found one error that would have left units unrun (the driver at a plan limit), a control that could still change its store, a read without round 4's gates, and smaller errors. They are fixed here and in the code. No session had run.
- 22 December 2026, 13:38: one live call of the 2.1.288 binary with no task ("Reply with exactly: OK"), to see that it still reaches the model. It answered, `claude-opus-5-5` was the only model billed, and it cost $0.05.

## Amendments

1. **22 December 2026, after the pilot and before the main run.** All six pilot checks pass over 96 sessions: 96 of 96 fills hold four rows, 48 of 48 +Placebo stores equal their fill, +H saved every taught correction that it can save (6 of 6 first tries), no arm ran a hippo command, and 96 of 96 cells have a record. One +H session is void (it read a file outside its folder), and one session lost a prompt hook. No repeat rate was read.
2. The printed text of pilot check 6 changed after the freeze. The frozen script failed the check on a void session, but this file asks only for a record and a grade. The script now names voids on their own line and does not fail the check. No other rule, arm, gate or read changed.
3. The pilot cost $0.38 a session at list price, so the main run will record approximately $950 and not $740. Spend is still measured and not capped.
4. `start-pilot.ps1` and `start-drive.ps1`, which start the lanes, are now in `docs/evals/z0-r6/ops/`.
5. **23 December 2026, during the main run and before any read.** The width cap goes from three lanes to six, so that the run ends sooner. Lanes 0 and 1 started on 22 December at 19:24 UTC and lane 2 on 23 December at 11:30 UTC, inside the first cap. The extra lanes take units from the same queue, in the same order, under the same checks before each unit: the box check, the pins check, the hook hold (while it holds, only lane 0 starts a unit) and 15 GB of disk with 6 GB of memory. Both arms of a pair still run in one unit, one session at a time and in turn, so a busier computer meets both arms alike. No arm, task, seed, gate or read changes.
6. Since 23 December at 13:31 UTC, the processes of the run have the Windows priority "above normal" (`protect-run.ps1`). Other work on the computer had made hooks pass their 5 second limit: 16 of the 60 memory-on sessions that started from 12:00 to 13:30 UTC had a cancelled hook, against 0 of 215 from 06:00 to 10:00 UTC. The drop list and the hold rule stay as registered.
7. **One slip.** On 23 December at 13:24 UTC, a status check printed the last five lines of one unit's log (q140, seed 3). Those lines say, with the arm code, whether each of five sessions solved its task. They hold no repeat verdict. Amendments 5 and 6 come from times, hook counts and processor load only. From then on, status checks read times and counts with scripts that never print a grade.
8. `drive-r6-lane3.sh`, `start-lane3.ps1`, `drive-r6-extra.sh`, `start-extra.ps1`, `protect-run.ps1` and `run-priority.ps1` are now in `docs/evals/z0-r6/ops/`.
9. **Two more secondary reads, added on 23 December 2026 before any read.** At 13:53 UTC, +Placebo had 11 void sessions of 267 and +H had 1 of 265. In each one the agent read outside its own folder. A void session's memory stays for the later tasks of its (repository, seed), and only its own position is dropped. So after the one read, `scripts/token-eval/z0-r6-voids.mjs` reads the memory-on pair twice more: without every position from the first void of a (repository, seed) on, and without every (repository, seed) that holds a void. Both arms lose the same positions. These reads carry no verdict and change no gate; the dropped positions make their own gate line say G4. The count of void sessions per arm is printed with the result, as planned.
10. **23 December 2026, 15:07 UTC, before any read.** The drivers now write the output of a unit to a file (`C:/z0-runs/r6/unit-<n>.out`) and no longer read it through a pipe. A session of q188 had started GnuPG's background programs, which outlived the unit and held the pipe open. So lane 0 started no unit from 14:14 UTC, when q188 ended with exit 0, until 15:07 UTC. Lanes 0, 1, 3 and 4 started again with the new drivers while none of them ran a unit; lane 2 takes the new driver after its unit ends. The queue, the claims and the checks before each unit are the same, and no session changed.
11. **23 December 2026, 17:20 UTC, before any read.** At 17:13:28 UTC, something outside the run ended the four launch scripts of units 9 to 12 (q162, q156, q132 and q184), which had started from 16:53 to 16:57 UTC, together with the console programs of their runners. Each runner then failed at its next `git` call and stopped, after 6, 10, 4 and 6 sessions. We do not know which program did it. The four folders are now outside the root (`C:/z0-runs/r6/stopped/<unit>-w1-stopped1`) and are never read, and the units are back in the queue. By the rule above, each one runs again from its first task, with all its seeds, in a new folder; its name is `-w1`, because the driver gives a first launch that name. The decision comes from process times and session counts only. `proc-recorder.ps1` now writes each program start and end with its exit code.
12. **Correction to 11, 23 December 2026, 19:20 UTC, before any read.** The cause was our own priority script (amendment 6), and nothing outside the run. `run-priority.ps1` put programs of several units in one shared Windows job. Windows can hang such a job below the job of its first member, and a Node program ends its own job, with all jobs below it, when it exits. So the end of one program could end the launch scripts and consoles of other units. It happened again at 19:01:57 UTC, when the runner of q262 ended: unit 13 (q190) stopped after 37 sessions and runs again in full, as in amendment 11. The runner of q262 itself had ended normally, with 60 of 60 sessions and its own last line in the log. Only its launch script was gone before it could write the exit code, so we wrote that file (`0`) by hand and the unit counts as ended. The script now gives each program a job of its own. A test with dummy programs shows the fault with the old script and not with the new one, and `job-map.ps1` shows that no launch script, console or driver of the live units is tied to another program. The decision comes from process times and session counts only.
13. **24 December 2026, 00:34 UTC, before any read.** The width cap goes from six lanes to twelve, so that the run ends sooner. Lanes 6 to 9 start now. Lanes 10 and 11 can start after one hour in which no more than two further sessions lost a prompt hook. If more than two are lost in any hour, lanes 6 to 11 take no further unit. The reason is room on the computer: 894 sessions with memory on started from 17:00 UTC on 23 December, with five or six lanes, and none had a cancelled hook. The new lanes take units from the same queue, in the same order, under the same checks before each unit as in amendment 5, and the hold rule stays as registered. Both arms of a pair still run in one unit, one session at a time and in turn, so a busier computer meets both arms alike. No arm, task, seed, gate or read changes. The decision comes from times, hook counts, and processor and memory load only. The script is `drive-r6-more.sh`.
14. **24 December 2026, 01:31 UTC, before any read.** Another session checked the read code against this file, on made-up records only. The primary, its intervals, both codings and the gates matched. Four other things are now fixed in `z0-read-r6.mjs` and `read-r6.sh`. (a) The drops take the lesson of family q145-f2 out of its records and leave the records. The primary leaves these first tries out, but the table of "own memory held the lesson" and "lesson shown" counted them as no repeat, up to 3 for each arm. A first try now counts there only if it still holds a lesson. (b) The list of "one repository left out" holds only repositories with a pair left. (c) The read prints how many sessions have no recorded cost, because its spend counts them as zero. (d) `read-r6.sh` runs the pins check of every unit before the first score, never reads a pair again once it has a result, and saves the list of units and the count of lost hooks. On made-up records, the rates, the primary, the other tests and the gates print the same numbers before and after the change. Two notes on earlier rules. An operator's status check, twice an hour, applies the stop rule of amendment 13; no driver counts it, and a lane that waits in the hook hold can take one more unit after the stop file appears. At 01:08 UTC, lanes 6 to 9 got the stop file, because other work on the computer goes first. Round 4's rule runs a leaked (repository, seed) once more in all arms; no driver does that. No session has leaked so far, and if one does, an amendment before the read says how it runs again.
15. **Record, 24 December 2026, 09:45 UTC, before any read.** The operator looked for the reason why one memory-off repository (gr3) had no new result for 44 minutes, and printed its list of session attempts. An apply task gets a second attempt only after a failed first try. So the list showed the result of the first try of five apply tasks of gr3, with their arms; three of them are first applies, which the memory-off pair counts. The repository was not stuck, and nothing was decided or changed because of the list. The operator did not print the list of any other repository, and the memory-on pair is not affected. No arm, task, seed, gate or read changes.
