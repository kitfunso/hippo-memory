# Property tests and the defect ledger

Each past defect gets a property test that fails when the fix is taken out. The ledger lists the defects. A replay proves each row: it plants the defect again and expects the test to fail.

| File                 | What it holds                                                                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defect-ledger.json` | `rows`: the defects found by the frozen searches at 43b8f694f, ids `D-0001` and up. `intake`: fixes merged after that commit, ids `DI-0001` and up.   |
| `plants/<id>.patch`  | The patch that puts one defect back.                                                                                                                  |
| `plants/index.json`  | For each plant: its patch, the files it touches, its owner test, the pinned test title, the failure the pinned test must show and the build it needs. |
| `frozen-issues.json` | In `scripts/defects/`: the numbers of the issues that existed at 43b8f694f.                                                                           |
| owner test files     | The tests a row names. A property case lives in the file that owns its contract, in `tests/<area>/`.                                                  |

## The count of defects

`node scripts/defects/discover.mjs` runs the frozen searches and prints each count. Add `--json` for one JSON line, `--commit <sha>` to search another commit. At 43b8f694f it prints 674 CHANGELOG bullets under Fixed, 153 under Security, 1 changelog.d bullet, 645 fix commits on the shipped paths and 14 issues. The 14 come from `scripts/defects/frozen-issues.json`, a list of issue numbers checked in at that commit, so the count does not move when someone opens an issue. The snapshot applies to the commit it names, whatever the spelling of the id: `git rev-parse` resolves both before they are compared. `--live` adds a second count from GitHub on its own line, `live GitHub issues now (not frozen)`; it needs `gh` and is never part of the frozen count. A bullet counts at any indent, under any `##` to `######` heading that starts with Fixed or Security, also below a deeper heading inside that section.

## The states of a row

A row moves along these edges and no others (`MOVES` in `scripts/defects/ledger.mjs`).

| From    | To                     | When                                                                                      |
| ------- | ---------------------- | ----------------------------------------------------------------------------------------- |
| listed  | notabug, written, gone | The fix changed no behaviour, a test is written, or evidence shows the behaviour is gone. |
| written | red, stuck             | The plant makes the test fail, or the test stays green.                                   |
| stuck   | written, noprop        | The test is rewritten, or no property can say it.                                         |
| red     | proved                 | The plant is removed and the test passes.                                                 |

`proved`, `noprop`, `gone` and `notabug` are final. A `noprop` or `gone` row never counts toward property coverage. A `noprop` row names the example test that covers it and the reason.

## A fix adds a row

On a pull request the `checks` job runs `node scripts/defects/require-row.mjs HEAD^1 HEAD`: master against the PR merged into it, which is what a squash lands. It refuses the PR when it touches `src/`, its own title or the title of a commit on those files starts with `fix` (`fix:`, `fix(scope):`), and it neither adds or changes a row in `defect-ledger.json` nor adds one line `No ledger row: <reason>` to a `changelog.d/` note. The fold leaves that line out of `CHANGELOG.md`. CI passes the PR title in `PR_TITLE`, because a squash merge makes it the commit title on master. CI reads a changed title only when the PR is armed again or gets a new commit. A branch cut from a fix that has landed, which changes the same file again, gives a reason that names that PR. A release PR that carries its own fix adds the row, since the fold takes the reason away. To run it by hand, merge master into the branch, then: `PR_TITLE='<title>' node scripts/defects/require-row.mjs origin/master HEAD`.

## Add a row

1. Append a row to `rows` (or `intake`) with state `listed`, the wrong behaviour in one sentence, and its sources: commits, CHANGELOG bullets, fragments, issues. A commit with several fixes gives one row for each behaviour.
2. If the fix changed no behaviour, set `"state": "notabug"` and a `reason`. If the behaviour no longer exists, set `"state": "gone"` and `evidence`: a test or a trace, never a deleted file.

## Add a test

1. Find the file that owns the contract and add the case there: use the owner file; make a new file only for a contract no file owns. Use `forAll()` from `tests/_helpers/property.ts` and a real store from `makeRoot`. A test that starts a child process ends in `.process.test.ts`, as in `AGENTS.md`.
2. Give the pinned test a title that no other test in the file has, and register it once in the plain form `it('title', () => {...})` or `test('title', () => {...})`: a string title and a function written inline, with no `.each`, `.skipIf`, options, timeout or named handler. The replay finds it by title. The ledger check and the replay read the form with the TypeScript parser (`scripts/defects/pinned-test.mjs`). They look only at calls to `it` or `test` with that title, so a `console.log` of the title does not count, and they refuse any other form before they run anything, with a message that names the plain form. The run must then report exactly one test with that title, so a second registration under another name leaves the row unproven.
3. Check by hand that it fails with the fix taken out. Set the row to `written` with `"test"` set to the owner file.

## Add a plant

1. Make the patch in a disposable worktree, never in your own tree: `git worktree add --detach ../plant-<id>`, take the fix out of the source there in the smallest change that brings the old behaviour back, run `git -C ../plant-<id> diff -- <files> > tests/property/plants/<id>.patch`, then `git worktree remove --force ../plant-<id>`. A patch may change source files only. It may not change the owner test, a test setup file, `vitest*.config.*`, `scripts/lib/test-*`, `scripts/defects/`, a `package.json`, a `tsconfig*.json` or anything under `tests/`, and the replay refuses one that does. The paths come from the patch headers, read as `git apply` reads them: the `diff --git` line, both sides of a rename or a copy, the `---` and `+++` lines and quoted non-ASCII names, and never a hunk line that only looks like a header. So a name `git diff` quotes cannot hide. A hunk that ends before the line counts its `@@` header gives, or ends inside its last line, is an error, as it is for `git apply`. So is a binary patch that is not whole: each of its hunks needs a `literal` or `delta` line, whole lines of base85 data and a blank line after them, and its data must inflate to the size the hunk gives. `defect-ledger.process.test.ts` checks this reading against `git apply --numstat`.
2. Add an entry to `plants/index.json`:
   - `id`, `patch` (`tests/property/plants/<id>.patch`) and `files` (the files the patch touches, as its `diff --git` lines list them).
   - `owner`: the test file of the row. `assertion`: the pinned test title.
   - `failure`: a stable piece of the message the pinned test fails with under the plant, such as `expected '' to be null`. Run the plant once and copy it from the report. The plant counts only when the pinned test fails with this text, so a failing `beforeEach` or a crash does not count. The replay refuses a plant whose `assertion` or `failure` is missing, not text or blank, before it runs anything.
   - `build`: `none` when vitest runs the owner from `src`; `dist` for a `.process` or `.server` owner, which runs `npm run build` first; `package` for an owner that needs `npm run build:all` and `npm pack`.
3. `tests/property/defect-ledger.process.test.ts` checks that every plant agrees with its patch, its owner and its row.

## Replay

```bash
npm run replay -- D-0001 D-0002
npm run replay -- --write D-0001
npm run replay -- --json D-0001
npm run replay -- --json --proved
npm run replay -- --json --proved --shard 2/6
```

With no id, the replay runs every row that holds a plant, then prints a line for each ledger row it did not replay and how many rows of the whole ledger are proved. Each run copies the files git tracks or does not ignore into a fresh folder in the temp directory and links `node_modules` into it. The plant copy gets its own git root, so `git apply` works when the temp directory sits inside another checkout, and a patch that changes no file, content or mode, is an error. A text file that differs only in CRLF or LF line ends counts as unchanged; a binary file, one with a NUL byte in its first 8000 bytes as git reads it, is compared byte for byte. Git runs without the caller's `GIT_DIR`, `GIT_INDEX_FILE` and the other names `git rev-parse --local-env-vars` prints, so a replay from a git hook reads its own tree. `--proved` replays only the rows that are `proved`, so a plant that is still `written`, `red` or `stuck` stays out of the run. Pass `--root <dir>` for another tree, `--node-modules <dir>` for another install (the replay also loads TypeScript from it, so the tree needs no install of its own) and `--timeout <seconds>` for the limit on each build and test run (1200 by default).

| Phase   | What happens                                                                      | Expected            |
| ------- | --------------------------------------------------------------------------------- | ------------------- |
| clean   | Copy the files once for each build kind in the run, build it, run the owner test. | PASS                |
| plant   | Copy the files again, apply the patch, build, run the owner test.                 | FAIL with `failure` |
| restore | Run the owner test again on the clean copy of the plant's build kind.             | PASS                |
| ledger  | The verdict.                                                                      | proved              |

Before a plant runs, its row must name its owner as the test, an owner that runs dist (a `.process` or `.server` test, `.ts` or `.mjs`, as `scripts/lib/test-project.mjs` names them) may not ask for no build, and the pinned test must be in the plain form. A patch that does not apply, changes no file or changes a protected file, or a build that fails, prints as `PATCH ERROR` or `BUILD ERROR`.

A row is `proved` only on one complete chain of evidence. Each of the clean, plant and restore runs must show all of these:

1. Vitest ran to an exit code: it did not run past the timeout and no signal stopped it.
2. The replay reporter, `scripts/defects/replay-reporter.mjs`, armed its event log (`.replay-<phase>.json.events`) when it loaded, and appended each event to it as it happened, up to the process exit. The log holds no runner error that vitest logged, no uncaught exception, no unhandled rejection and no forced exit (`onProcessTimeout`), and the `exit` event comes right after the process drained (`beforeExit`). An error thrown by a later `exit` handler is in the log too, so it also counts.
3. Vitest reported no error outside a test, and it ran the owner file once, in one project. Two projects that hold the owner give two runs, and the proof needs one.
4. The owner file loaded, and no suite or file hook failed.
5. Each test ran once. Each run passes `--retry=0`, and a retry from a describe block or a tag, or a repeat, still shows as a second run.
6. Each hook that started also ended. The log holds each `onHookStart` and `onHookEnd` event, never a single state per hook, so a later end cannot hide an earlier failure.
7. No test skipped itself while it ran (`ctx.skip()`). Vitest replaces the result of such a test and drops the errors of its hooks, cleanups and callbacks, so no evidence shows how they ended. Skip a test up front with `it.skip`, `it.skipIf` or `it.todo`; those tests never start and do not count.
8. The exit code and the end state agree with the test results: exit code 1 when a test failed, 0 when none did.
9. Exactly one test has the pinned title.
10. The body log of the pinned test reads one start and one end, both from that one test. In each run the replay rewrites the pinned test in its copy, so that vitest runs the pinned function through `__replayWrap` from `scripts/defects/replay-wrap.mjs`, imported under a name the owner file does not use. The wrapper calls the pinned function with the arguments vitest gives it, and appends the start of the call, then its return or its throw, with the id of the test that ran it, to `.replay-<phase>.body`. The id and the abort signal come from the first argument, which is the pinned test's own context, so a test that runs at the same time as it cannot lend its id. Vitest picks the fixtures a test requests from the parameters in the text of its function, and the wrapper gives vitest the text of the pinned function. So the pinned test requests the same fixtures as before, and its parameters and names stay as written. The owner file gets its own text back after the run, and the wrapper file is removed.

Then the phase gives its own outcome. In the clean and restore runs, every test passed and the body returned: `PASS`. A failed test there gives `FAIL`. In the plant run, the pinned test failed with exactly one error that holds the `failure` text, and the body threw that same message before vitest aborted the test: `FAIL`. A throw after the abort is a timeout that reached the body through the test's signal, and it never counts. A failure from a hook, a hook cleanup, an `aroundEach`, an `onTestFinished` callback or a fixture never counts either: the body did not throw it. A plant that leaves the pinned test green, with a body that returned, is `stuck`.

The verdict is `proved` only for clean `PASS`, plant `FAIL` and restore `PASS`. It is `stuck` for clean `PASS` and plant `PASS`. Every other run is `unproven`, and `--json` gives the reason: the phase and the first link of the chain that is missing. A run that broke a link prints as `SETUP ERROR`, and a pinned test that failed in any way other than the plant's prints as `OTHER FAILURE`, each with its detail, apart from `FAIL`.

Exit code: 0 when every row is proved, 1 when a row is stuck, 2 when a row is unproven.

`--write` moves each row along the edges above: written to red to proved, written to stuck, and stuck back through written to proved. It leaves the file alone when no edge leads there: a proved row never goes to stuck. It writes the file in the layout `oxfmt` keeps, so a replay leaves no formatting diff.

## Check the patches

```bash
node scripts/defects/replay.mjs --check-patches
```

The `checks` job of `ci.yml` runs this on each PR. It runs the apply check of the replay (`applyPatch` in `scripts/defects/replay.mjs`) on each proved plant, in a copy that holds only the files the patch names. It builds nothing and runs no test. It takes no argument except `--root <dir>`. Exit code: 0 when each patch applies, 1 when one does not, 2 when no row is proved or the check cannot run. A row that is not proved yet is not checked.

A patch that does not apply fails the PR check. The output gives the patch name, the `git apply` error and a `Fix:` line. The PR that edits a hunk of a plant refreshes the patch in the same PR: follow "Add a plant", then replay the id until it prints `proved`.

Two PRs can each pass this check alone and still make a patch stale when both merge. The first PR edits a hunk, and the second PR does not know it. Then the nightly plants job fails with `PATCH ERROR` for that id, and the `notify` job opens or updates the "Nightly CI failed" issue. Refresh the patch as the `Fix:` line says.

The nightly run uses the newest Node 24. A Node change can move the check at which a planted test fails: Node 24.13 reads a text up to its first zero byte, and a newer one reads all of it. Pin a `failure` text that holds on both.

## The nightly plants job

`nightly.yml` runs `npm run replay -- --json --proved --shard <part>/<parts>` in its `plants` job, once for each number in `matrix.shard`. A replay takes about 25 seconds a row and the list only grows, so the parts run side by side. Each proved plant is in one part, and each part gets an even count of each build kind. When a part nears an hour, add the next number to `matrix.shard`; the number of parts follows by itself. A part fails when a proved plant leaves its test green (exit 1), when a replay cannot run (exit 2) or when it runs past its timeout. A red part does not stop the others. A timeout ends a job as `cancelled`, so the `if` of the `notify` job names `failure` and `cancelled` for each job in its `needs`. A manual cancel of the run also opens the issue.

To test the notify path with no branch edit, run the Nightly workflow by hand (`workflow_dispatch`) and set `plants_timeout` to `1`. Each plants job stops after one minute and `notify` opens or updates the issue. The default is 120 minutes.

## A stuck row

Never weaken the plant to make the test fail. Rewrite the test so it fails with the plant (`stuck` to `written`), or record `noprop` with the example test that covers the behaviour and the reason no property can say it.
