# Z0 round 4 resume: state map (Amendments M and N)

This page lists every piece of runner state that a later cell reads, where it lives, and how `ab-run.mjs --resume` rebuilds it or why it refuses. It also gives the write order of one cell and what a stop at each point leaves on disk.

The rule: when any state cannot be rebuilt exactly, the resume refuses, and it refuses before it writes anything.

## 1. Entry points

| Entry | What it does |
|---|---|
| `ab-run.mjs --resume <evidence>` plus the stopped launch's own flags and `--out` | Runs every check, copies `--out` to `<out>-before-resume-<k>`, does the disk actions, appends a `resume` ledger line, then runs the rest of `plan.json` and prints the usual `Records:` line. |
| the same with `--dry-run` | Runs every check and prints one JSON line per check and per action. It writes nothing. Temp files go under the OS temp folder only. |
| `s4-run.ps1 ... -Resume <evidence>` | The launcher hook. It skips the "already holds a run" refusal, needs `run/plan.json`, adds `--resume` to the same argv it builds for a launch, and logs to `resume-<k>.log` and `.err`. With `-PlanOnly` it runs the resume dry run on `run/`. With no `-Resume` the launcher is unchanged. |
| `z0-resume.ps1 -Evidence <file>` with `-DriveLog <drive.log> -Folder <unit>`, `-LaunchLine <line>` or `-RunFlags <flags>` | Rebuilds the stopped launch's `s4-run.ps1` flags from the driver's `launch <name> pid <pid> <flags>` line, or takes them as given. `-Checkout` and `-TokenSchedule` replace the old values. `-DryRun` maps to `-PlanOnly`. `-PrintOnly` prints the flags and stops. It never reads or prints a token: `s4-run.ps1` reads the token as before. |

Code: `scripts/token-eval/resume.mjs` (checks, actions, hand-off), `scripts/token-eval/resume-state.mjs` (per-run rebuild), `scripts/token-eval/run-state.mjs` (test seams: state dump and crash points). Hooks in the runner: `runSteps(ctx, steps, { runs, from })`, `runShape` and `settingsText` split out of `startRun`, `endVenv` exported, a warm-up file tag, and `snapFromLine` and `copyMatchesLine` in `surfaces.mjs`. With no `--resume`, `crashAt` and `stateDump` are null and every hook is a no-op.

## 2. Write order of one cell, and what a stop leaves

The cell is `runCell` in `task.mjs`. "Kept" means the cell's record is a complete line in `runs.jsonl`. The cut-off cell is the first plan cell with no kept record.

| # | Write | A stop after this point leaves | The resume |
|---|---|---|---|
| 1 | `teachSeen.add` (teach) | nothing on disk | rebuilds `teachSeen` from the kept teach cells |
| 2 | leakFrom record (a leaked run's later cell) | the record | kept; no stage |
| 3 | `stageTask`: venv, `checkoutBase` (work emptied, `.hippo` kept for hippo arms), setup (retried once), `setup-try1.txt`, `venv.txt` | a fresh checkout, maybe a failed setup, a venv folder | Case B (below): the rerun redoes the checkout; `createVenv` clears a left-over venv |
| 4 | baseline snapshot, `hippo init` once, carry, `commitInstructions`, `holdPre` | the work dir with carried files; for the first hippo cell an initialised store | Case B; a hippo run with no init yet gets `work/.hippo` and `hippo-home` emptied |
| 5 | `pre-session` snapshot: copy to `snap/<run>/<arm>/seed<n>/pre-session`, ledger line | the snapshot and its ledger line | Case A: surfaces restored from the snapshot |
| 6 | leak or ancestor void at pre-session (record, `run.changes`) | the record | kept; `changes` rebuilt from the predicted pre-session files |
| 7 | session 1 (attempt line, transcript, `<task>.json`) | a partial transcript, attempt lines | Case A; transcripts named by the cell's attempt lines move to the cut-off folder |
| 7a | usage-limit wait: `<task>.limit<k>.txt`, sleep, `moveToken`, `resetTask` | limit files; during `resetTask` a fresh checkout with a failed setup and unrestored surfaces | Case A; limit and setup files move; surfaces restored |
| 7b | limit waits run out (throw) | limit files, `ABANDONED` | Case A; `ABANDONED` moves |
| 8 | lesson turns (`pre-resume` snapshot, resume transcript, `cutoffs/<pos>-<k>`) | resume transcripts, limit cut folders | Case A; `<pos>-*` cut folders move under `limit-cuts/` |
| 9 | settle, `end` snapshot (hashes only) | the `end` ledger line | Case A |
| 10 | `hippoEnd`: `captured` (S2 teach), `injected` line | the `injected` line | Case A |
| 11 | `noteWorktrees`, `taught`, `run.changes` (carry), hidden tests, `sessionRecord` (`seenErrors`), grading bundle and `grade.json` | grading files | Case A; the cell's grading files move |
| 12 | record line | the record | kept |
| 13 | `dropAfter`; `endVenv` in the `finally` of `runTask` | a venv folder of a kept cell | `finish-venv`: `endVenv` runs for that cell, with the run's task env |
| 14 | `progress.last`, state dump, next cell | nothing | nothing to do |

Case A: the cut-off cell has a `pre-session` ledger line (stops at rows 5 to 11).

- Its transcripts move to `cutoffs/<run>/<arm>/seed<n>/resume-<k>/projects/`. A transcript moves when an attempt line of the cut-off task names its id. An id that no attempt line and no kept record names moves when all its files were born after the `pre-session` time. Mixed birth times refuse.
- If the run had no session before the cut-off cell, every `claude-config` and `codex-home` entry born after the `pre-session` time moves. The entries `hippo init` made before it (the hook file `claude-config/settings.json`) stay, since init does not run again. In that case the `pre-session` line must list no memory or user instruction files, or the resume refuses.
- `restoreSurfaces` puts every surface back from the `pre-session` copy. It must verify, or the resume stops with the backup in place.
- `initDone` is set after the state dump, the same as `resetTask`: no second `hippo init`.
- Ancestor instruction files born after the `pre-session` time move.

Case B: no `pre-session` line (rows 1 to 4). The surfaces have not been touched by the cut-off cell, except a first `hippo init`. A hippo run with `initDone` false gets `work/.hippo` and `hippo-home` emptied. Its `claude-config` and `codex-home` entries (the hook file that init wrote) move to the cut-off folder. The rerun's init then starts from the same empty store and homes.

In both cases these things move to `resume-<k>/`:

- the cut-off task's raw files, by a `<taskId>.` prefix that leaves out longer task ids
- its `attempts.jsonl` lines
- its grading files
- its `settle.log` lines
- `ABANDONED`
- a cut-off tail of `runs.jsonl` or `ledger.jsonl`

A cut-off run with no kept cell is removed whole after its files move, so `startRun` makes it fresh. The attempt lines must move: `z0-ledger.mjs` prices the last session line per task id.

## 3. State map

| State | Lives in | Rebuilt from | Refuses when |
|---|---|---|---|
| `ctx.records` | memory | the kept `runs.jsonl` lines | a line is not JSON and is not the last line; records are not a prefix of `plan.json` |
| `ctx.progress.last` | memory | the last kept cell | never |
| `ctx.leakedRuns` | memory | kept `leak` records without `leakFrom`; checked against every kept `leakFrom` | a `leakFrom` names a leak no kept record made |
| `ctx.foreignDirs` | memory | nothing; it must be empty | any kept or cut-off transcript has a tool input that names `worktree` |
| `ctx.token`, `tokenVar` | memory | start fresh | never (the token rule picks the token at start) |
| `run.teachSeen` | memory | kept teach cells | never |
| `run.initDone` | memory | hippo arm and any kept cell past setup | never |
| `run.sessionRan` | memory | any kept record from a session (has `surfaceRestored`) | never |
| `run.seenErrors` | memory | replay `transcriptWork` over the kept valid session cells, in order, with the same files the runner read | the replay gives other `toolCalls`, `fileReads`, `shellReads` or `repeatedErrors` than a record; an invalid (`workspace`) cell's transcripts hold new error signatures (the runner may or may not have counted them) |
| `run.taught` | memory | kept teach resumes: a result, or a timed-out resume that grew its transcript | an arm whose table `taught` is not null (A4, S4, X4) reads it, so the resume refuses those arms; for the others it is never read, and an unclear teach is a note |
| `run.changes` (carry arms) | memory | a forward pass over the kept cells past setup. The baseline is the stub tree (`baseRef` tree with the stub `CLAUDE.md`). The first cell of a hippo run replays the same `hippo init` (same dist hash) in a scratch folder with a scratch HOME and HIPPO_HOME. Each cell's predicted pre-session files must equal its `pre-session` hashes, and its merge counts its record's. The end files come from the grading bundle's `final` tree (via a temp bare repo with alternates), or from the work dir for the last cell. An ungraded cell (an invalid record has no bundle) gets its end files by content: each `end` hash is looked up in a pool of every instruction file in this run's bundles (`pre`, `first`, `final`), stub baselines and work dir. The next cell's `pre` tree holds the carried files. The end files must equal the `end` hashes. `changes = instructionDelta(stub, end)`. | the last cell's end files cannot be read back to the `end` hashes; an earlier cell's end files are lost, so a later baseline cannot be checked; `hippo init` fails in the scratch folder |
| `run.captured` (S2, A2) | memory | for each kept teach: later kept valid applies' `chain.captured`; else `capturedBy` over a temp copy of the store, if the store's hashes still equal the teach's `end` line (or the cut-off cell's `pre-session` line). Both sources must agree. | no later valid apply records it, the store has changed since the teach's end, and a remaining apply of that lesson needs it |
| `run.env`, `launchEnv` | memory | `runShape` with this shell's env | the env names (with the task venv for `--venv`) differ from the last kept record's `envKeys` |
| settings file, hippo shim | `settings/`, `runs/.../bin` | written by this checkout into a temp folder and compared | bytes differ |
| work dir, homes, memory surfaces | `runs/<run>/<arm>/seed<n>/` | kept as they are after the last kept cell; the cut-off cell's changes are undone (Case A or B) | the `pre-session` copy is not restorable or does not match its ledger line |
| hippo stores | `work/.hippo`, `hippo-home` | as above | as above |
| Claude Code version, hippo dist | records | this box and checkout | either differs from a kept record |
| `hippoCommit` | records | reported (`hippoCommitSame`), not checked | never; see section 5 |

## 4. Checks before any write, in order

1. The evidence file exists and is not empty. Its sha256 and first 500 characters go into the `resume` line. The text is never read for meaning.
2. Design r4, no Codex arm, no arm that reads `taught`.
3. `plan.json` exists and equals the plan these flags build.
4. The records are a prefix of the plan, and at least one cell is left.
5. Fewer than two earlier `resume` lines. Not a repeat: the newest earlier resume has another step, or another evidence sha256 and another `ABANDONED` first line.
6. No live `node` process with `ab-run.mjs` and this `--out` in its command line.
7. No ledger line past the cut-off cell. Every kept session record has an `end` line.
8. Claude Code version and hippo dist equal the kept records'.
9. Leaks agree.
10. The cut-off cell's `pre-session` copy is restorable and matches its line.
11. No worktree use in any kept or cut-off transcript.
12. Every live run rebuilds (section 3), and its env names, settings file and shim match.
13. The cut-off cell's carry predicts its `pre-session` files, when that line exists.

The tool never prints a record field other than sequence, taskId, arm, seed, position and invalid. The `build` check prints only whether each value is the same.

## 5. Refusals and open items

- **S2 `captured` window (the main limit).** The hippo store is SQLite. Every S2 session changes its file hashes, and hippo can delete rows and rewrite content, so the store at a teach's end cannot be rebuilt. Between an S2 session after a teach and that lesson's first valid S2 apply record, a stop cannot be resumed. With the plan order teach, 2 tasks, apply, this is about half of each S2 seed. Fix for later runs: write `captured` to the teach record or a ledger line at `hippoEnd`. That is a runner change and needs a new freeze, so it does not help `gr3-w2-a5`.
- **Carry chain.** If a cell's end files are lost, `changes` cannot be rebuilt for the next cell, and the resume refuses. Lost means: no bundle `final` that verifies, a work dir that has moved on, and an end hash that no file in the pool has. That happens when an ungraded cell wrote a file that the next cell's carry merged or that no later cell kept.
- **Invalid `workspace` cells** whose transcripts add error signatures: refused, since the runner may have counted them.
- **Worktrees:** `foreignDirs` lives only in memory. Refused.
- **A moved `--out`:** the settings file and the hippo shim hold the old path, so the files check refuses. Resume the folder where it ran.
- **`taught` arms (A4, S4, X4) and Codex arms:** refused.
- **Non-surface home files.** Files the cut-off session made in its run (born after the boundary: its pre-session time, or the end of its last kept limit-hit attempt) move to the cut-off folder. A file that held content before the boundary and changed after it is a refusal. `claude-config/.claude.json` is put back from the first `backups/.claude.json.backup.*` that Claude Code made after the boundary, if that copy was last written before it; else a refusal.
- **`hippoCommit` and pins.** The pins file stays as it is. `--resume-of <stopped checkout>` makes the runner and the pins check compare the two `dist` folders byte for byte, check the dist hash against the pins, and check that the pinned commit is an ancestor of the resume checkout's HEAD. Records then keep the pinned `hippoCommit`, and the `resume` ledger line names the resume commit as `resumeEntry`.
- **`exit.txt`.** The resume moves `run/exit.txt` to `run/exit-before-resume-<k>.txt` once it has its backup and its lock, so the watchdog and the watchers see a live run. The resume launch writes its own exit code to `<folder>/resume-<k>.exit.txt`, and writes `run/exit.txt` only when `run/resume.lock` names its runner and the old `exit.txt` was already moved, so a refused or failed resume leaves the stopped run's file as it was.
- **Lock.** A real resume creates `run/resume.lock` exclusively before it reads the run folder. A lock whose process is dead is cleared. Any error before the first change frees the lock. The quiet window skips the lock file.
- **First cells and follow-up turns.** A limit hit on a run's first cell, or in a cell's follow-up turn, is a refusal: the resume cannot carry those retry counts.
- **Ledger lines of the cut-off cell** stay in `ledger.jsonl` before the `resume` line. The resume reads the newest line per cell and kind. No analysis script reads ledger lines by kind.

## 6. Tests

Results: see section 7.

Both new files are in `EVAL_TESTS` (`vitest.config.ts`), so `npm test` skips them and `npm run test:eval` runs them. The crash file took 8245 s on the home box, and the eval harness job has a 30-minute limit. So the crash file runs only with `Z0_RESUME_CRASH=1`, and CI skips it. Run it by hand: `Z0_RESUME_CRASH=1 npx vitest run --config vitest.eval.config.ts tests/token-eval-z0-r4-resume-crash.test.ts`.

- `tests/token-eval-z0-r4-resume.test.ts`: the kept-prefix rule, cut file tails, the plan check, the repeat rule, the live-process match, and each early refusal through `resumeRun` dry runs.
- `tests/token-eval-z0-r4-resume-crash.test.ts`: the fake agent on arms S1 (carry) and S2 (carry, capture, hippo), 2 seeds, 4 positions (teach, plain with LIMIT and a setup gate, plain, apply). A teach and an apply need 2 tasks between them (prereg 118), so 3 positions cannot hold both. The arms go in as `S2,S1`, so the plan puts S2 n1 (the LIMIT cell) at cell 2, straight after the graded S2 t1. In S1 the fake's `hippo remember` fails, so each S1 teach (cells 0 and 9) is an ungraded invalid record. The S1 stops after it test the end-file recovery by content. A child process (`tests/fixtures/z0-resume-child.mjs`) runs `runAll` or `resumeRun`. A crash point calls `process.exit(86)`, which runs no `finally`. Each stopped run is resumed, the first resume stops again at a second point, and a second resume finishes. The stop points are:
  - after `pre-session`, then after the `end` line
  - mid-session, then before the record
  - between positions, then during the usage-limit wait
  - a `resetTask` throw in `prepare` during the limit wait, then the throw at the end of the limit waits
  - after the record and before the venv cleanup (with `--venv`)
  - a run's first cell after its `pre-session` line (a fresh restart), then after an `end` line
  - a failing apply after its follow-up turn, past its `pre-resume` snapshot (a world where a1 writes a bad lesson file)
  - a resume itself stopped while it copies, after its backup, at a failed warm-up, after its moves and after its `resume` line, each redone from the journal
- Single-stop tests: a limit hit on a run's first cell and in a follow-up turn (refusals), a replay whose setup fails (no record), the capture window, the tamper cases, the setup-baseline case, and the external kill.
- Each finished run is compared with an unstopped run of the same plan:
  - Records are equal after dropping `startedAt`, `wallMs`, `sessionId`, `resumeSessionId` and `hippo.sessionId` (timing and ids). The presence of each id, the record's link to its last session attempt, and the list of attempt lines per run are equal too.
  - The per-run state dump (`run-state.mjs`) is equal after each cell, and at the rebuilt point. Paths are replaced by `<out>`. Hippo entries drop their time fields and other entries' ids, and id lists count as their length.
  - Each cell's `end` surface hashes are equal, apart from the hippo stores. The hippo stores are compared by entry content, since SQLite bytes differ per run.
- In this world only a teach writes to the S2 store, so no stop falls in the S2 window. A second world adds `PLANT:` to n2, so n2 writes to the store. A stop at the S2 apply's pre-session (cell 6) checks the `captured` refusal, and the dry run leaves the tree digest unchanged.
- A stop at cell 3 checks the refusals for a broken snapshot (a copy), a broken carry hash on cell 0 (a copy) and a changed S2 t1 transcript. The transcript case uses the stopped folder itself, because a copy fails the settings-path check first.

## 7. Results

All runs used the fake agent on dummy data in the OS temp folder, one vitest at a time, with `--config vitest.eval.config.ts`. Final code, 2026-12-02:

| Check | Result |
|---|---|
| `tests/token-eval-z0-r4-resume.test.ts` | 35 of 35 passed (19 s) |
| `tests/token-eval-z0-r4-runner.test.ts` | 22 of 22 passed (8 s) |
| `tests/token-eval-z0-r4-launch.test.ts` | 22 of 22 passed (229 s) |
| `tests/token-eval-z0-r4-resume-crash.test.ts`, full file, `Z0_RESUME_CRASH=1` | 16 of 16 passed (1541 s), with the mid-session external kill test |
| the same file on the round-3 code | 14 of 16 passed (1789 s); the 2 failures are fixed in 10.5 |
| the final unit and launch files on the round-2 code (the `review2` copy) | unit 8 of 35 fail, launch 1 of 22 fails |
| the final unit and launch files on the round-1 code | unit 21 of 35 fail, launch 2 of 22 fail |

The old-code runs show that the new tests catch what each round fixed. The round-2 copy needed one export line (`export { cutRunHomeMoves }`) so the test file could load.

Round 1, on older code: the crash file passed 7 of 8 in 8245 s, and its one failure was a test bug, since fixed. `tests/token-eval-z0-r4-fake.test.ts` passed 27 of 31. Its 4 failures were 300 s timeouts, and the base runner code gives the same timeouts on this box.

Bugs that the runs found and fixed:

- `hippo init` adds a block to the root `CLAUDE.md` at a hippo run's first cell. The carry check refused until the resume replayed init in a scratch folder.
- An invalid record is not graded, so its end files had no bundle. The carry check refused for an S1 run after its ungraded teach until the content pool was added.
- With no session in the run yet, the home move took away `claude-config/settings.json`, which `hippo init` wrote before. Now only entries born after the pre-session time move. If init has not run, all entries move. No crash test reaches this case; the fix is from reading the code.
- `resume-state.mjs` held a raw NUL byte inside a string, so git and grep saw a binary file. It is now the escape `\0`.

## 8. Review round 1 (Astra), finding by finding

Each fixed finding names its test. Each finding that does not apply names the check that proves it for gr3-w2-a5.

1. Blinding: fixed. Every tool line goes through an allowlist of keys, session ids print as `<id>`, and moves print as counts. The resumed runner's own lines go to `<folder>/resume-<k>.log`, which nobody reads. Tests: unit "the printed lines"; crash `checkPrinted` on every leg.
2. Limit retries: fixed. Limit-hit attempts, their raw files and their attempt lines stay; numbering and the wait count go on from the next attempt (`ctx.attemptFrom`); a failed `retry-restore` is a refusal. Tests: crash chains "during the usage-limit wait", "setup fails on the usage-limit rerun" and "the limit waits run out".
3. Token: does not apply. The stopped launch had no `-TokenSchedule`, so no token move could have happened, and records hold no token field. Check: the launch line in `freeze/retry-launch-a5g.txt` has no `-TokenSchedule`.
4. Pins: fixed (section 5, `--resume-of`). Tests: unit "the resume build"; launch test "-Resume gives the runner the evidence, the backup folder and the stopped checkout".
5. Settings in a dry run: fixed. The expected settings are built in a temporary hook home, and its paths are mapped back. Test: unit "builds the settings it expects in a temporary hook home".
6. The cut-off session's home files: fixed (section 5, non-surface home files); a file outside the cut-off run that changed after the cut is a refusal. Test: crash "a runner killed from outside while its agent is mid-session".
7. Setup before the snapshot: fixed. With no `pre-session` line, the run's surfaces must hash to its last kept ledger line, no new file may be in its home, and its cut-off venv must not exist; else a refusal. Test: crash "a stop before the pre-session snapshot". The gr3 cut-off cell has its `pre-session` line.
8. First hippo init: fixed. A hippo cut-off cell whose run has kept cells but none staged is a refusal, and the replay checks its `pre-session` hashes against the ledger line before any session. No test reaches the refusal; every crash replay runs the hash check.
9. Worktrees: fixed. The scan reads the tool name with its input, and a `.git` outside a run's work folder is a refusal. Test: unit "counts a worktree tool by its name".
10. Exclusive use: fixed. Every process whose command line or exe path names the run folder or the unit folder, other than the tool and its parents, is a refusal; then a lock file, and a 20-minute quiet window (longer than the 15-minute limit wait). Tests: unit live-process, lock and quiet cases; crash kill test.
11. `exit.txt` on a refused resume: fixed (section 5). Test: launch test "a resume the tool refuses leaves the stopped run's exit.txt as it was".
12. Mid-session kill test: added. The fake agent writes, then blocks; the test kills the runner from outside; the resume refuses while the agent lives, then resumes after it ends. Test: crash "a runner killed from outside".
13. Setup that changes instruction files: does not apply. The gr3 setup builds a venv and writes no instruction file, and the replay compares its `pre-session` instruction hashes with the ledger line before any session. Check: the dry run's `cut-off-carry` check passes.
14. Other runs' surfaces: fixed. Each live run's surfaces must hash to its last kept ledger line. Test: crash tamper case with a memory file that no session wrote.
15. Half-done recovery: fixed. A journal beside the backup holds the plan before any change; every apply step can run again; a rerun redoes from the journal. Test: crash "a resume stopped after its backup, at a failed warm-up and after its moves".
16. Backup: fixed. It holds the whole run folder with `repo-cache`, in `--backup-dir` (`C:/z0-backup`), outside the run. Tests: unit backup path; crash `checkResumeTrail`.
17. Launch conditions: does not apply. The resume takes the stopped launch's flags from its launch line, and the plan, pins, env-name, settings and shim checks compare them; `s4-run.ps1` has no session-timeout flag, and the toolchain env comes from the same `s3x-env.ps1`. Check: `z0-resume.ps1 -PrintOnly` shows the launch line's flags plus the resume flags.
18. Error history: fixed. A kept transcript written after its `end` line is a refusal. Test: crash tamper case that appends to a transcript.
19. Snapshot copies: fixed. The copy is checked path for path, and a link is a refusal. Test: unit "two memory files with their contents swapped".
20. Repeat stops: fixed. The evidence file needs a `Cause:` line, and a repeat is the same step with the same cause. Tests: unit cause and repeat cases.
21. Venv cleanup: fixed for the double write (`packages_end` is written once). The final-cell case does not apply: gr3 has 199 cells left. Tests: unit "finishes a venv whose packages_end line is written"; crash venv chain.
22. Kept records: fixed in the crash test (the kept prefix byte for byte; ids and transcript links checked).
23. Store state: fixed. The state dump holds each hippo store's logical entries, and an O1 and S5 world runs. Tests: crash state compare in every chain, and the kill test on O1 and S5.
24. Warm-up on resume: fixed. The warm-up runs after the backup and before any change; a failed warm-up leaves no `resume` line and no `ABANDONED`, and the next resume redoes from the journal. Test: crash journal chain, second leg.

## 9. Review round 2 (Astra and Neon), finding by finding

Reviews: `C:/z0-watch/resume/review2/review-astra.md` and `review-neon.md`. Both said "no". Each line says fixed with its test, or does not apply with the check that proves it for gr3-w2-a5. "R1-n" is a round-1 finding as each reviewer graded it again; "A-n" and "N-n" are the new findings.

Round-1 findings, second look:

- R1-1, N-4. Blinding of `resume-<k>.log`: does not apply. The brief for this resume says a resumed run writes its log the same way a normal run does, and nobody reads that file; `run.log` holds the same lines. The tool's own lines carry only allowed keys. Checks: crash `checkPrinted` on every leg; the stage-5 dry-run output check.
- R1-2, A-3, N-5, N-6. Limit hits the resume cannot carry: fixed as refusals. A limit hit on a run's first cell (the resume restarts that run) and a limit hit in a follow-up turn (`<task>.resume-limit<k>.txt`) both refuse before any write. Test: crash "refuses a usage-limit hit it cannot carry". The gr3 cut-off cell is position 10 of its run, so it is not a first cell.
- R1-3. Token: holds (both reviewers). The stopped launch had no `-TokenSchedule`, and records hold no token field. The resume adds a schedule because the brief asks for one.
- R1-4, N-2. Shims across checkouts: fixed. The resumed runner writes new shims that point at the stopped checkout's `bin/hippo.js`, the shim check expects that path (case-blind), and `resumeBuild` needs `bin` byte for byte the same. Tests: unit "keeps the pinned commit ... same dist and bin"; launch test 11 with a separate stopped checkout; the stage-5 dry run checks the live S2 and S5 shims.
- R1-5. `CLAUDE_CONFIG_DIR`: fixed as a refusal before the settings check. Test: unit "a shell that sets CLAUDE_CONFIG_DIR".
- R1-6, N-11 (second half). Home files the cut-off session deleted, replaced or changed under `claude-config/projects`: does not apply. The runner's own usage-limit retry (`resetTask`, `task.mjs` 163 to 170) puts back only the surfaces and the instruction files, so the uninterrupted runner leaves the same kinds of files to its retry. Every surface is hash-checked against the `pre-session` line before the replayed session (`expectPre`). Check: `task.mjs` `resetTask`; crash replays run the hash check.
- R1-7, A-9, N-3. A stop with no `pre-session` line: fixed. `restoreCut` returns when there is no line, and the checks use the run's last kept line. Tests: crash chain "between positions (after cell 1)", now run to the end with no dry-run shortcut, and "a stop before the pre-session snapshot".
- R1-8. First hippo init: fixed as a refusal. No test reaches it. The gr3 cut-off run is O1, which has no hippo. Check: the dry run's `cut-off` line names arm O1.
- R1-9, A-none, N-13. A worktree made outside the run folder and lost when a later cell's checkout replaced `work/.git`: does not apply. The scan reads every tool input of every kept transcript, including the text of a written script. The only "worktree" text in the 12 gr3 task stubs is a docstring for people (`tests/utils/maintenance/test_edge_dedup_scenarios.py` line 19), which no script runs. Check: `git -C <run>/repo-cache/gr3 grep -l -i worktree $(git for-each-ref --format='%(refname)' refs/eval)` gives that one file; the dry run's `worktrees` check passes.
- R1-10, A-6, N-14 (lock part). Exclusive use: fixed. A real resume takes `resume.lock` with an exclusive create before it reads anything, clears a lock whose process is dead, and frees the lock on any error before its first change. The quiet window also runs on a redo and skips the lock file. A writer that names the folder by a relative path is not found by the scan, but the 20-minute quiet window still holds. Tests: unit lock test; crash journal chain, copying leg.
- R1-11, N-8. `exit.txt` after a later failure: fixed. `s4-run.ps1` writes `run/exit.txt` only when the lock names its child and the old `exit.txt` was already moved, and the tool frees the lock on an early error. Tests: launch test "a resume the tool refuses leaves the stopped run's exit.txt"; crash journal chain checks the lock is gone after the failed warm-up.
- R1-12. Kill test: fixed (both reviewers).
- R1-13. Setup that changes instruction files: fixed with a check. Every kept staged cell of an arm with no carry and no hippo must show, in its `pre-session` line, the stub's own instruction files; else a refusal. In gr3 the O1 cells give this check its cells. Tests: crash kill test (a changed O1 line refuses); the stage-5 dry run prints `setup-baseline` with its cell count.
- R1-14. Other runs' surfaces: fixed. A run with no kept ledger line refuses if it holds memory files, and a last line that lists a link or an unreadable file refuses. Test: crash tamper test, link case.
- R1-15, A-5, A-7, N-12 (journal part). Recovery: fixed. The journal holds the run folder, the cut-off step and a digest of the kept records, is written through a temporary file and a rename, and a crash after the `resume` line redoes the same resume. Tests: unit journal binding; crash journal chain legs: copying, backed up, failed warm-up, moved, logged.
- R1-16, A-11. The backup as a readable copy: does not apply as new exposure. The operator's own copy `C:/z0-backup/gr3-w2-a5-stop1` has held the same files since the stop. No gr3 task stub names `z0-backup` (check: `git grep -i z0-backup` over the 12 stub refs finds none). A redo reads its moves from the journal, never from the backup's file times. Follow-up for the analysis: search the resumed cells' transcripts for `z0-backup`.
- R1-17. Launch conditions: does not apply. `C:/eval-authors/s3x-env.ps1` last changed on 2026-11-03, before the stopped launch. Under it, the launcher's PATH gives `python` = `C:\Users\skf_s\AppData\Local\Programs\Python\Python312\python.exe`, Python 3.12.10, which are the `home` and `version` in the cut-off cell's own `venv/10/pyvenv.cfg`. Check: dot-source the file, run `Set-S3xEnv python <unit>`, then `(Get-Command python).Source` and `python --version`.
- R1-18. A transcript replaced with its old modification time: does not apply. Only a deliberate edit can do that; no process writes a kept transcript after its `end` line (the late-write check).
- R1-19. Snapshot copy names: fixed. A copy folder whose name is not the one a restore reads fails the match. Test: unit "refuses a copy of a hippo store saved under another folder name".
- R1-20. Free text as the cause: does not apply. The repeat rule needs a prior resume, and gr3 has none. Check: the dry run's `resumes` line says prior 0.
- R1-21, A-15. Venv lines: fixed. The normal path is back to the frozen code; only the resume path skips a complete `packages_end` line, and it cuts a torn one first. Test: unit venv test (normal double write, resume skip, torn line).
- R1-22. Test strength: fixed in the crash test. The record compare now also checks the `hippo.sessionId` presence, that each record's session is the last session attempt in `attempts.jsonl`, and the full list of attempt lines per run. A last record with no newline is the unit tail case.
- R1-23. Store compare: the session-accounting rows and the strength and retrieval fields are not compared. They change with wall time, so two clean runs never match on them. The entry text, provenance and config are compared after each cell.
- R1-24, A-13, N-9. Warm-up: fixed. Each warm-up attempt has its own folder and tag (`warmup.resume-<k>`, then `-2`), so the spend ledger counts each once. A repeat costs one short call per model, and a warm-up on an account at its limit fails before any change. Test: crash journal chain, failed warm-up leg.

New findings:

- A-1. Setup fails on the replay of a cell whose stopped run passed it: fixed. The runner throws and writes no record. Test: crash "a replay whose setup fails ... writes no record".
- A-2. A failed replay replaces the snapshot: fixed. The replay checks the surfaces against the `pre-session` line before it writes its own snapshot. Test: every crash replay after a `pre-session` stop.
- A-4, N-10. The boundary for the cut-off cell's files after kept limit hits: fixed for ancestor files, which now use the same boundary as home files and transcripts. The gr3 cut-off cell has no kept limit hit, so its boundary is its `pre-session` time. Check: the dry run's `cut-off` line `limitAttempts`.
- A-8. One source in two moves: fixed; moves are unique by source. A redo that finds a file moved once already puts the second copy under a free name in the cut-off folder, and the restore runs again from the same backup copy, so the run ends the same.
- A-10, N-1. Outside writes: fixed. The cut-off run's whole `snap` folder (with `pre-resume`) is its own, and the cache exception is the exact stub ref of the cell's task and arm. Test: crash "a failing apply stopped after its follow-up turn". The cut-off run's `raw` and `grading` folders take only runner writes; a regrade process there would show in the process scan and the quiet window.
- A-12. Freeze tag: fixed. `resumeBuild` needs a `z0-r4-freeze-*` tag on HEAD. Test: unit resume-build test (untagged refusal).
- A-14. Completion line in `resume-<k>.log`: does not apply as a correctness issue. `z0-unit-record.mjs` still marks the unit done from all 288 records (`all-records`). Only `stop_finished` in `s4-units.sh`, which stops a runner that printed `Records:` and then hung, does not see the resumed runner; that costs liveness only. No watcher in `C:/z0-watch` reads `run.log`.
- N-7. A resume stopped while copying refused itself: fixed (lock first, quiet window skips the lock). Test: crash journal chain, copying leg.
- N-11 (first half). A `.claude.json` backup inside a new `backups` folder: fixed; moved folders are searched for the backup. Test: unit "restores .claude.json from a backup ... in a backups folder it made".
- N-14 (other parts). A backup folder inside the run folder is now a refusal (unit backup test). The home check stays after the backup, because it writes into the run folder.
- N-15. Stale crash suite: the full crash file ran again on the final code (section 7), with new legs for the copying stop, a `pre-resume` stop, a fresh first-cell restart, the limit refusals and the setup-failure throw.

## 10. Review round 3 (Astra and Neon), finding by finding

Reviews: `C:/z0-watch/resume/review3/review-astra.md` and `review-neon.md`. Both said "no". This was the last round, so the runtime code stays as both reviewers read it. One test assertion changed (10.1). Every other finding is listed below. Each one is either out of reach of this resume or has no effect here, and each has a check that proves it. "A3-n" and "N3-n" are the round-3 findings. The check scripts and their outputs are in `C:/z0-watch/resume/checks/`. They read the live unit only for file names, sizes, times and plan fields, and they never write to it.

Corrections to section 9: R1-13 said the O1 cells give the setup-baseline check its cells. That is wrong. All four gr3 arms carry (`arms.mjs` 74 to 88), so that check covers no gr3 cell. R1-3 said the resume adds a token schedule. It does not (10.2).

10.1 Fixed (test only)
- A3-14 (first half), N3-1 (test part), N-15. The kill test changed an O1 `pre-session` line and expected the setup-baseline refusal, which skips every carry arm. Now it expects the carry rebuild refusal (`resume-state.mjs` 178) with the O1 cell in its text. The old assertion fails and the new one passes: `crash-kill.log`, 1 passed. N3-1's `ReferenceError` claim is wrong: `resume.mjs` 522 and 523 declare and use `record`.

10.2 Removed by the launch
- A3-2, R1-3, A-12 (schedule part). Token rule: the resume runs with `-TokenVar Z0_SUB_TOKEN_3` and no `-TokenSchedule`. The runner keeps the token that it reads at its start and waits at its limit. That is the stopped launch's rule (Amendment L), and Amendment M keeps it. The operator chose the token, as Amendment L did. Records hold no token field. Check: the stage-5 dry-run argv holds no `--token-schedule`.

10.3 Does not apply to this resume, with the check
- A3-1, N3-1, R1-13. Carry baseline: the rebuild takes each cell's baseline from the stub, and the runner takes it after setup. These differ only if setup writes an instruction file. All 12 gr3 tasks have one setup (`python -m pip install -q uv && python -m uv sync --extra dev --active`). It ran in a scratch clone at each task's `baseRef`. For each task, the setup exits 0, the instruction files are the same before and after (none), and `git status` is empty. Check: `checks/setup-probe.sh` and `setup-probe.log`. The rebuild also checks every kept cell's predicted `pre-session` hashes and merge counts against its ledger line and record.
- A3-3, R1-17. Python on replay: today's setup of `gr3-f1-a1` installs 192 packages. 191 are the same names and versions as in the stopped cut-off venv. The one difference is `uv` itself (0.13.10 then, 0.13.12 now). `uv lock --check` passes for all 12 tasks, so `uv sync` installs from the committed lock. The frozen setup installs the newest `uv` at every cell and every limit reset, so an unstopped run also changes `uv` between cells. Check: `setup-probe.log`, last diff.
- A3-4, N3-5, R1-6, N-11. Home rollback. The cut-off session changed no file in place that existed before its `pre-session` time: 0 in `claude-config` (with `projects`), `home`, `scratch`, `hippo-home` and `codex-home`. It made these new files: `.claude.json` (an atomic replace), one `.claude.json` backup, `plugins/store`, `sessions/<pid>.json` and `.key`, one shell snapshot, and its own transcript. The tool moves all of them to the cut-offs folder. It deleted one file through Claude Code's backup rotation: every gr3 run holds exactly 5 `.claude.json` backups at 10 to 12 sessions, and so does a finished a4 run. The unstopped session deletes the same oldest backup, and Claude Code reads a backup only to repair a broken `.claude.json`. The restore source is the one backup born after the `pre-session` time with a write time before it, which is Claude Code's copy of the file at the session start. Check: `checks/cut-check.mjs`, `cut-check.out`, and the backup count over `runs/gr3/*/seed*/claude-config/backups` (`ls -A`).
- A3-5, N3-2, A-1, A-2, N-5, R1-7, R1-8. First-cell replay: the cut-off cell is position 10 of a run with 10 kept cells, and it has its `pre-session` line. Check: the dry run's `cut-off` line, and plan step 89 = `gr3-f1-a1` O1 seed 5 position 10. A second resume at a run's first cell needs these fixed first.
- A3-6, A3-7, N3-6, R1-2, A-4, N-10. Lost limit evidence and ancestors after a limit: the runner died at 18:37:54 UTC through `taskkill /F /IM node.exe`, while the agent (`claude.exe` 60532) lived on (stop evidence). So no session result, with or without a limit, reached the runner. The unit holds 0 limit-marker files over 89 cells. Check: `find <unit>/run/raw -name '*.limit*.txt' -o -name '*.resume-limit*.txt' | wc -l` = 0, and the dry run's `limitAttempts` 0.
- A3-8, A3-9, N3-3, N3-4 (second half), N3-15 (journal part), R1-15, A-5, A-7, A-8, N-12. Redo after a broken recovery: these reach gr3 only if this resume stops between its first change and its `resume` line, or a journal write fails. The ledger ends with a newline (259 lines, 0 `resume` lines), so no torn tail exists to cut again. Check: the stage-6 check reads the journal phase `resumed`, one `resume` line and a new `pre-session` line. If any is missing, the operator does not redo. The operator stops and reports, and the tool's backup is the restore source.
- A3-10, N3-10, R1-10, R1-11, A-6, N-8, N-14. Lock races and the exit file: one launch only, and `run/exit.txt` exists (2 bytes). So `s4-run.ps1` writes a new one only after the tool moved the old one. No `resume.lock` exists. The launcher runs `z0-pins-check.mjs --resume-of` before node starts (`s4-run.ps1` 123 to 128), so the backup never comes before the pins check. Check: process list at launch, `test -s <unit>/run/exit.txt`.
- A3-11, N3-14, R1-20. Second resume: this is resume 1 (0 `resume` lines). Check: the dry run's `resumes` line, prior 0.
- A3-12. Shim case: all 8 saved shims (S2 and S5, seeds 4 and 5) are byte for byte the shims the tool generates. Seeds 6 to 9 have no run folder yet. Check: `checks/shim-check.mjs`, `{"shims":8,"bytesEqual":8}`.
- A3-13. Blinding of a refusal or an error: the tool prints a reason only when it refuses or throws. The operator reads the dry-run and launch output only through `checks/say-filter.mjs`. It passes only allowed keys and masks every path below the unit folder and every id. Check: the filter's `linesOutsideAllowlist` count is 0.
- A3-14 (second half). The S2 tamper cases: each assertion names the exact `checkUntouched` text (`resume.mjs` 389 and 391). So a pass shows that check fired, and a settings or shim refusal fails the test. Check: the full crash run (section 7).
- N3-4 (first half). Parent and child moves for `.claude` and `.claude/rules`: the cut-off run root holds no `.claude` folder. Check: `ls -d <unit>/run/runs/gr3/O1/seed5/.claude` fails.
- N3-7. A stop with no `pre-session` line: the cut-off cell has one (`cut-check.out`, `preSessionLines` 1).
- N3-8, A-10, N-1. Earlier cells' `raw` and `grading` files: in the cut-off run, the only files changed after the `pre-session` time are the cut-off task's own 2 raw files. Grading has 0. The cut-off run's `pre-resume` snapshot (2 files) and `pre-session` snapshot (3 files) were born before that time. Check: `cut-check.out`.
- N3-9, A-12 (wrapper part). Wrapper path: the stage-5 dry run runs `z0-resume.ps1`, then `s4-run.ps1 -PlanOnly -Resume`, then `ab-run.mjs --resume --dry-run` from `wt/r4f6` with `--resume-of wt/r4f` on the live unit. The real launch runs the same wrapper, and the stage-6 check reads the first new ledger lines. Launch test 11 covers a separate stopped checkout. No fixture test runs the non-dry wrapper; this is an accepted gap.
- N3-11, R1-16, A-11. The backup folder as a readable copy: `readcheck.mjs` 196 to 235 never put sibling folders in a class. `gr3-w2-a2`, `-a3` and `-a4` (a4 holds 231 records of the same tasks, with other arms' memory) have been readable to every gr3-w2-a5 session since its start. So has the operator copy `gr3-w2-a5-stop1` since 1 Dec. A recursive search from `C:/` is still the `ancestor-search` class. Follow-up for the read: count the resumed transcripts' lines that name `z0-backup` (a count only).
- N3-12, R1-9, N-13. Foreign worktrees: the runner lists them from `git worktree list` after each session (`task.mjs` 402 to 411). None of the 8 live work repos has `.git/worktrees`. The kept transcripts name no worktree (the dry run's `worktrees` check), and the 12 stubs name one only in a docstring. Residual: a worktree that an earlier cell made through a command that does not hold the word, and that a later checkout dropped.
- N3-13, A-14. Liveness: `stop_finished` does not see `resume-<k>.log`. This costs liveness only. The operator watches the resumed process by pid.
- N3-15 (tag part). `z0-resume.ps1` always passes `-ResumeOf`, so the freeze-tag check runs. Check: the dry-run argv holds `--resume-of`.
- R1-18. A replaced transcript with an old time stamp: in the cut-off run, no file under `projects` that existed before the `pre-session` time changed (`cut-check.out`). The rebuild refuses if any kept record's tool and error counts differ from its transcripts.
- R1-21. A stop after the last record: 199 cells remain.
- R1-22, R1-23. Test strength (forked transcript links, `token_ledger` rows): the gr3 cut-off cell is O1 (no hippo store) in its first turn (no fork). The other runs are not replayed; they are checked by hash.
- R1-24. Paid warm-up repeats: cost only, with no effect on records.

10.4 Found by the operator
- O-1. The live-writer scan matches any text in a command line (`resume.mjs` 69 to 75). The operator's own `claude.exe` and both `timeout.exe` hold this brief, which names the unit folder. A detached launch loses its parent chain, so the scan would take the operator for a live writer and refuse. That refusal is safe, but it blocks the resume. Launch rule for this resume: the launching PowerShell stays alive until the journal file exists (inspection passed), so the operator's processes are the tool's ancestors. Root fix for a later freeze: match whole argv words, as `s4-procs.ps1` does.
- O-2. The stop came from another session's `taskkill /F /IM node.exe`, which can come again. Stage 7 tests a renamed node copy for the runner.

10.5 Fixed after round 3 (found by the full crash run)
- The full crash file ran on the round-3 code: 14 of 16 passed (1789 s). Two tests failed. Neither had run to its end before, because an earlier full run was stopped. No reviewer read the two fixes below, since round 3 was the last round.
- F-1. "setup fails on the usage-limit rerun at cell 2": the dry run refused, because 3 git object files in `repo-cache/seqF` had new times. A usage-limit rerun calls `checkoutBase` again (`workspace.mjs` 193), which makes the stub commit again (`stubBaseCommit`, `workspace.mjs` 22). Its fixed dates give the same object ids, and git writes a new time on an object file that it already holds. Fix: `changedSinceCut` (`resume.mjs` 315) skips loose object files in the cut-off cell's own cache. An object file has the hash of its content as its name, and the runner reads the cache only through refs, which the check still covers. Effect on gr3: none. 0 of the 482 files under the live unit's `repo-cache` changed after the cut-off cell's `pre-session` time. Test: the failing test now passes.
- F-2. "refuses on each broken hash": the `lost` and `linked` cases ran on a copy of the stopped folder. A copy fails the settings-path check first, as section 6 says for the transcript case. Fix (test only): both cases run on the stopped folder and undo their change after the dry run.
- Open: lint. `node scripts/check-lint-ratchet.mjs` fails on this change: 11 rules rise, most from `no-shape-in-symbol-names` (46 hits) and `require-safety-comment-for-type-assertion` (20 hits). `z0-r4-freeze-5` already fails the same ratchet on 3 rules, so the freeze line has not been held to it, and CI runs it only on pull requests and master pushes. The renames and the cast changes stay out of this freeze, so the code that runs is the code that was tested. Fix them before any merge to master.
