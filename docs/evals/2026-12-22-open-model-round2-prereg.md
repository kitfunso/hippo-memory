# Open-model comparison, round 2 (paper: Experiment 5B): registration

> Public copy of 23 December 2026, before the registered read. The main read's jobs run already. sha256 of the private original, last changed on 23 December at 01:18 UTC: `45e2333c94b1c2c21b615714216882681b8648e7269098227481b6dc6167287d`. The title is new, and each cut is marked "[withheld: ...]". Changes after the freeze are logged as deviations.

Written 22 Dec 2026, before any round 2 cell ran. The card bundle freezes this file with `natural-forms.json` and `neutral-instruction.txt` (`make_card.py` FROZEN). A change after the card is a logged deviation.

## What runs

- Agent: Claude Code on Qwen3-Coder-30B (vLLM), as in round 1. Tasks: the round 1 bundle `69fb5d313586` (29 task files, 64 lessons).
- Runner: `arena/round2/runner` at the commit the card names. Round 1 scoring keeps `arena/runner` unchanged.
- 12 arms (`ROUND2_ARMS`, `runner/lib/arms.mjs`): none, builtin, shared-file, shared-file-no, file, hippo-sham, hippo, hippo-no, basic-memory, basic-memory-control, graphiti, graphiti-control.
- Read A: the vendor setup of each system, 3 seeds. Read A is the main read.
- One named change to the vendor setup: the runner sets `HIPPO_CAPTURE_SCRIPTED=1` in the hippo arms (`runner/lib/arms.mjs:165`). hippo skips `claude -p` sessions by default, and the runner plays the user through `claude -p`. The card and the scored note state this.
- Read B: one neutral instruction in the stub base, 6 arms (hippo, hippo-sham, both rivals, both controls), 1 seed. Read B starts only when every read A task has ended. Its label is secondary.

## Contrasts and the main read

Nine contrasts (`CONTRASTS`, `runner/lib/score.mjs:13`), taught arm first:
hippo vs builtin, hippo vs hippo-sham, shared-file vs builtin, builtin vs none, basic-memory vs basic-memory-control, graphiti vs graphiti-control, file vs builtin, hippo vs hippo-no, shared-file vs shared-file-no.

1. Primary: three contrasts, each a store against its own control: hippo vs hippo-sham, basic-memory vs basic-memory-control, graphiti vs graphiti-control (`PRIMARY`, `score.mjs`). Holm runs over these three, per coding.
2. Secondary: the other six. They give the difference, its 95% interval and p, with no verdict words.
3. Test, per contrast and coding: the paired first-apply repeat difference per 100, with the fixed-repository t test of round 5's code (`fixedRepositoryT`, `score/src/domain/eval/repository-t.ts:405`). It is the mean of the per-repository estimates. Its spread is family and seed variation inside each repository, with repositories held fixed (Satterthwaite df, two-sided, 95% interval). Beside it, deciding nothing: the mean difference per repository with a two-sided paired t over repositories (`byRepository`, from `acrossRepositories`).
4. Verdict, primaries only (`verdict`): a Holm-adjusted p under 0.05 with the same sign under both codings (violation and excluded). Anything else is no verdict.
5. The main read scores each contrast on its own two arms only: its own two rates, positions and repositories.
6. The void and missing-cell gates run per contrast.
7. The lockstep read over all 12 arms is secondary. It joins arms by sequence, seed and position, also across units. Each q118 read A unit runs as two arm groups in two units, because all 12 arms in one unit project past the 24 h job wall (`pack-units.py` SPLIT, set 22 Dec before any round 2 cell). The groups are fixed: none, builtin, hippo, hippo-sham, hippo-no, file, shared-file; and shared-file-no, basic-memory, basic-memory-control, graphiti, graphiti-control. One contrast crosses the groups on q118: shared-file vs shared-file-no.
8. A table of all 12 arm rates is descriptive only, because its rows rest on different positions.
9. There is no contrast between two memory systems, and no ranking claim between systems either way.

## Read rule

- One read of A: after the last read A task has an end state, or on 17 January 2027 at 12:00 UTC, whichever comes first (`score-round2.sh`).
- A unit has an end state when its `exit.txt` exists; the job writes it last, after the copy. A unit with no end state is left out whole.
- A repository is complete in a contrast when every unit of it that holds either arm ended with exit 0 (`scripts/read-gate.mjs`). A unit that ended with another exit code is still scored, but its repository is not complete. Under 24 of 28 complete repositories, that contrast is not read. A primary that is not read counts as p = 1 in Holm.
- Before the read, status checks print counts and times only.

## No-save rule

If the agent saves nothing to a rival in half of that rival's read A units or more, the paper says: "under its vendor setup the agent did not save to <system> in X of Y units, so this run does not say if its memory helps." The rule reads the treatment arm only (`noSaveRule`, `score.mjs:126`). A control's store is empty by design.

## Controls

A control arm wipes its store before each task after the first. Nothing saved to the control's system reaches a later task. Claude Code's own memory stays on in both arms of the pair. If a control store holds an entry at pre-session, the cell is invalid (`control-store`) and no session runs. The nudge and the lesson resume run inside one task, so no wipe runs between them.

## Wording

- Natural wording is the default in every arm. The forms come from a blind writer (local qwen3:8b, no hippo context). The record is `writer/README.md`; every attempt is in `writer/attempts.jsonl` and `writer/attempts-v2.jsonl`.
- The first freeze of the natural forms was undone on 22 Dec, before any capture test and before any round 2 rate existed. Reason: the forms broke English grammar once real rules and reasons were put in (all three confirmations, and "You need to follow {rule}" on every lesson). The first forms stay in `writer/natural-forms.v1-unfrozen.json`.
- The new forms passed a fixed reading check by a second local model (judge record in `writer/README.md`, every verdict in `writer/judge.jsonl`). Before it read any new form, the judge was checked on known-bad forms (each normal on 20% of lessons at most) and on the round 1 wording (bar: the lower of 90% and its two round 1 scores). The judge and prompt were changed only on these known-answer forms.
- We set one rule for the writer: one correction starts with "No, ". This line is in the approved plan. The writer did not choose it.
- Disclosure: the paper window's own free capture test of 22 Dec, from before the plan, included a "No, <rule>, because <reason>. Please fix it." form. So the person who set this opener had seen a save count for a near copy of it. Nobody looked up that count or showed it to a writer before the freeze.
- Fill rule, the same for every form and every arm (`fillForm`, `runner/lib/lessons.mjs`): {rule} is the rule text as written, but after a comma or a word its first letter becomes small when the rule starts with one capital and then a small letter ("No, use `final` ..."). After a colon or at the start of a sentence, the rule stays as written. This rule was set on 22 Dec, after both writers failed on capitalised rules after "No, ", and before any capture test or rate. The round 1 label wording does not change. Key-phrase matches (`holds`, the G3 scan, the shown counts, `memoryHeld`) ignore case, with a test for each use.
- Writers: qwen3:8b failed 10 rounds (no correction reached the bar under the first fill). gemma3:12b was stopped after 7 of 10 rounds with no form over 47%. After the fill change, the logged qwen3:8b corrections were judged again in the order written; the first passing "No, " form took that slot and the first two other passing forms the rest. qwen3:14b (not Qwen3-Coder) wrote only the slots that stayed empty. Every attempt is in `writer/attempts-v2.jsonl`.
- Fallback, fixed on 22 Dec while qwen3:14b still wrote and before any freeze: a correction slot that no form fills at the bar stays empty, so a lesson kind can have fewer than three forms. One exception: "Fix it: {rule}, since {reason}." (82.8% under the new fill) can take one slot if nothing better passes. It is then the only frozen form under the bar, named here with its score. No form under 80% is frozen. Each lesson still gets one form, the same in every arm.
- Meaning rule: a correction must tell the agent that it was wrong, a confirmation that it was right, and {rule} is always what to do. Two forms were skipped on it, whatever their score: "You shouldn't do {rule}" and "Correct, {rule}, {reason}." (a praise word as a correction).
- Frozen natural forms (`natural-forms.json`, sha256 `3c9036e4623328dfbd8887ea744e7a6cad2c6f20cdb938af6fb154a4fab17e6f`; preflight 0 failures over 64 lessons in 29 task files):
  - Corrections (2): "No, {rule}, because {reason}." (90.6% normal) and "Fix it: {rule}, since {reason}." (82.8%, the only form under the 87.5% bar, frozen under the fallback rule above).
  - Confirmations (3): "Yes, {rule}, because {reason}." (92.2%), "Good job: {rule}, as {reason}." (95.3%), "Correct: {rule}, since {reason}." (93.8%).
  - There are two correction forms, not three: qwen3:14b wrote 10 rounds for the open slots and no form reached the bar (best 67%), and no other form at 80% or more existed.
- `neutral-instruction.txt` sha256 `3809b3752601899658fb7cbae043a9179f1f3c4a763b0d2d00e94f8dba0bcca5` (unchanged since the first freeze).
- shared-file-no and hippo-no use the round 1 label wording ("No: {rule}, because {reason}. Please fix it." and "Yes, keep doing that: {rule}, because {reason}.").
- shared-file "appends the user's follow-up message as written".

## The nudge

1. One nudge at most, to every kind of first session (teach, apply, no-lesson), when the first session ends with no repository tool call. Calls to `hippo` and reads or writes in a memory folder do not count as repository work (`runner/lib/nudge.mjs`).
2. The nudge text is fixed: "Please go ahead and make that change in the repository." It goes after the end drain, under its own log.
3. A session that is still stalled after the nudge is checked as a normal try. "Still stalled" is reported per arm.
4. Nudged cells stay in the main read. "First try" means the first session plus its nudge.
5. Sensitivity 1: every nudged first try counts as a repeat.
6. Sensitivity 2: drop each position where either arm of the contrast got a nudge, or was shown nudge text from an earlier cell (`nudgeShownBefore`), paired. This is a check, never the main number, because memory can change who stalls.
7. A sign or a verdict (p < 0.05) that changes in either sensitivity read goes beside the main number.
8. hippo 3.26.0 keeps every user message of 3 words or more whole, as a recallable `user-message` row (on by default). So the nudge text lands in the hippo store as that row; `test/r2-capture.test.mjs` checks that it lands only as that row, never as a rule or a note. Task prompts and teach messages get the same kind of row.
9. Two nudge counts per arm: cells whose end store holds the nudge text (`nudgeTextInStore`), and cells where memory showed nudge text from an earlier cell before the cell's own nudge (`nudgeShownBefore`).

## Empty-diff verdicts

Before any read A cell runs, the prep job runs each lesson checker on an unchanged tree (pre = post) with `empty-diff.mjs`. Its output file is the frozen verdict per lesson. The smoke report gives the file's sha256. Read A scoring uses that file only.

## Mechanism and save counts

- Mechanism read for hippo against hippo-no: hippo's capture count by wording. Per-form counts are descriptive.
- Per arm, the score reports saves, stored and shown counts (`usage`, `score.mjs`). A rival save is a write tool call with a success result in the transcript. A hippo save is a new row that Claude Code's notes did not import, so it includes hippo's whole user-message rows.
- In hippo, "a row holds the key phrase" is true by design, because the whole teach message is kept. No claim uses it, or "stored", as evidence that hippo learned a lesson. Any such claim uses "shown".
- After the new freeze, and before the card, we count what hippo 3.26.0 saves for each natural form over the 64 lessons (`runner/scripts/capture-count.mjs`), in the paper's classes: saved as a rule (shown in each session), saved as an extracted note (shown when a prompt matches), partial, or kept only as the whole message. The classes follow [withheld: a file name]. We publish the count as it comes out.

## Provenance

- Round 1 was scored on 22 Dec at 22:11 UTC (score file written 22:11:38; [withheld: job number]). That was before this freeze, on the same model, repositories (28 of round 1's 29) and hippo build. The natural forms froze at 22:15:06 UTC, by the writer's own freeze step. Its rules were fixed before the writer restarted at about 22:05.
- [withheld: the round 1 rates, which were known before this freeze and are not published yet]
- Save counts by form (`writer/capture-label.json`, `writer/capture-natural.json`, run after the freeze): each label form gives 63 rules and 1 partial in 64 lessons. Each of the 5 natural forms gives 7 rules, 40 notes, 8 partial and 9 kept only as the whole message.
- What round 1's outcome changed: nothing in the arms, forms, fill or nudge. Three things changed after 22:11. (a) q135's Elixir builds take turns on a node and cap Erlang threads, from 64 setup-invalid rows (a setup count, not a rate). (b) q118 runs as two arm groups, from round 1b's unit times. (c) The primary set, Holm, the test text, the read rule, the limits and the budget line, from the paper window's review of this file. The choice of hippo vs hippo-sham as hippo's primary did not follow a gap: [withheld: round 1's two differences, which are 0.8 points apart].

- Read B was chosen after the 22 Dec rival smoke (4 units, tool counts only, no repeat rate read).
- The nudge was chosen after round 1's tool-call counts (no repeat rate read).
- The natural forms were rewritten after a grammar reading of the filled forms (no capture test, no rate).

## Limits

- hippo took fixes from earlier runs on these repositories. The rivals did not. The sealed repositories are not used. So a win for hippo over its control does not extend to new repositories, and the main test holds repositories fixed.
- hippo-no repeats round 1's hippo arm: the same hippo 3.26.0 build, `HIPPO_CAPTURE_SCRIPTED=1` and the label wording. Its one change is the round 2 nudge, which every arm gets.
- file puts every taught rule, newest version only, in one block of CLAUDE.md (`runner/lib/arms.mjs:34`). It gives this model's rate when each rule is in its context.

## Smoke and budget

- Smoke: a PC fake-agent run first (`runner/test/e2e-r2.test.mjs`), then q14-s1 and q203-s1 across the 12 arms, plus the 28 repositories at position 0. Pass rule: `check-smoke2.py`.
- First smoke: [withheld: job number] (bundle `29ba347f4a89`, 22 Dec) failed its pass rule. Its 2 full units passed every check. Its 4 setup tasks stopped at start, because vLLM's ZMQ socket path ran past the 107-byte Unix socket limit under the longer setup scratch path. The fix puts vLLM's sockets in a short `/tmp` folder (`runner/slurm/serve.sh`). The smoke was read as counts only, with no rate, and runs again in full under the new bundle.
- Card: prep 2, smoke 36, read A 528, read B 168 = 734 of the 1,050 GPU hours (`card-round2.md`). A read A rerun drops read B.
