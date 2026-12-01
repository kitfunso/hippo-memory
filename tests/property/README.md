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

`node scripts/defects/discover.mjs` runs the frozen searches and prints each count. Add `--json` for one JSON line, `--commit <sha>` to search another commit. At 43b8f694f it prints 674 CHANGELOG bullets under Fixed, 153 under Security, 1 changelog.d bullet, 645 fix commits on the shipped paths and 14 issues. The 14 come from `scripts/defects/frozen-issues.json`, a list of issue numbers checked in at that commit, so the count does not move when someone opens an issue. The snapshot applies to the commit it names, whatever the spelling of the id: `git rev-parse` resolves both before they are compared. `--live` adds a second count from GitHub on its own line, `live GitHub issues now (not frozen)`; it needs `gh` and is never part of the frozen count. A bullet counts at any indent, under any `##` to `######` heading that starts with Fixed or Security.

## The states of a row

A row moves along these edges and no others (`MOVES` in `scripts/defects/ledger.mjs`).

| From    | To                     | When                                                                                      |
| ------- | ---------------------- | ----------------------------------------------------------------------------------------- |
| listed  | notabug, written, gone | The fix changed no behaviour, a test is written, or evidence shows the behaviour is gone. |
| written | red, stuck             | The plant makes the test fail, or the test stays green.                                   |
| stuck   | written, noprop        | The test is rewritten, or no property can say it.                                         |
| red     | proved                 | The plant is removed and the test passes.                                                 |

`proved`, `noprop`, `gone` and `notabug` are final. A `noprop` or `gone` row never counts toward property coverage. A `noprop` row names the example test that covers it and the reason.

## Add a row

1. Append a row to `rows` (or `intake`) with state `listed`, the wrong behaviour in one sentence, and its sources: commits, CHANGELOG bullets, fragments, issues. A commit with several fixes gives one row for each behaviour.
2. If the fix changed no behaviour, set `"state": "notabug"` and a `reason`. If the behaviour no longer exists, set `"state": "gone"` and `evidence`: a test or a trace, never a deleted file.

## Add a test

1. Find the file that owns the contract and add the case there: use the owner file; make a new file only for a contract no file owns. Use `forAll()` from `tests/_helpers/property.ts` and a real store from `makeRoot`. A test that starts a child process ends in `.process.test.ts`, as in `AGENTS.md`.
2. Give the pinned test a title that no other test in the file has, and register it once in the plain form `it('title', () => {...})` or `test('title', () => {...})`: a string title and a function written inline, with no `.each`, `.skipIf`, options, timeout or named handler. The replay finds it by title. The ledger check and the replay read the form with the TypeScript parser (`scripts/defects/pinned-test.mjs`). They look only at calls to `it` or `test` with that title, so a `console.log` of the title does not count, and they refuse any other form before they run anything, with a message that names the plain form. The run must then report exactly one test with that title, so a second registration under another name is a setup error.
3. Check by hand that it fails with the fix taken out. Set the row to `written` with `"test"` set to the owner file.

## Add a plant

1. Make the patch in a disposable worktree, never in your own tree: `git worktree add --detach ../plant-<id>`, take the fix out of the source there in the smallest change that brings the old behaviour back, run `git -C ../plant-<id> diff -- <files> > tests/property/plants/<id>.patch`, then `git worktree remove --force ../plant-<id>`. A patch may change source files only. It may not change the owner test, a test setup file, `vitest*.config.*`, `scripts/lib/test-*`, `scripts/defects/`, a `package.json`, a `tsconfig*.json` or anything under `tests/`, and the replay refuses one that does. The paths come from the patch headers, read as `git apply` reads them: the `diff --git` line, both sides of a rename or a copy, the `---` and `+++` lines and quoted non-ASCII names, and never a hunk line that only looks like a header. So a name `git diff` quotes cannot hide. A hunk that ends before the line counts its `@@` header gives, or ends inside its last line, is an error, as it is for `git apply`. `defect-ledger.process.test.ts` checks this reading against `git apply --numstat`.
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
```

With no id, the replay runs every row that holds a plant, then prints a line for each ledger row it did not replay and how many rows of the whole ledger are proved. Each run copies the files git tracks or does not ignore into a fresh folder in the temp directory and links `node_modules` into it. The plant copy gets its own git root, so `git apply` works when the temp directory sits inside another checkout, and a patch that changes no file, content or mode, is an error. Git runs without the caller's `GIT_DIR`, `GIT_INDEX_FILE` and the other names `git rev-parse --local-env-vars` prints, so a replay from a git hook reads its own tree. Pass `--root <dir>` for another tree, `--node-modules <dir>` for another install and `--timeout <seconds>` for the limit on each build and test run (1200 by default).

| Phase   | What happens                                                                      | Expected            |
| ------- | --------------------------------------------------------------------------------- | ------------------- |
| clean   | Copy the files once for each build kind in the run, build it, run the owner test. | PASS                |
| plant   | Copy the files again, apply the patch, build, run the owner test.                 | FAIL with `failure` |
| restore | Run the owner test again on the clean copy of the plant's build kind.             | PASS                |
| ledger  | The verdict.                                                                      | proved              |

Before a plant runs, its row must name its owner as the test, an owner that runs dist (a `.process` or `.server` test, `.ts` or `.mjs`, as `scripts/lib/test-classes.mjs` names them) may not ask for no build, and the pinned test must be in the plain form. A patch that does not apply, changes no file or changes a protected file, a build that fails, a pinned title that is missing or a test file that does not load is a setup error. So is a test run the replay cannot trust: vitest ran past the timeout or was killed, it caught an error outside any test (a crashed worker, an unhandled rejection), a `beforeAll`, `afterAll`, `beforeEach` or `afterEach` failed anywhere in the run, it recorded an error after its report, it did not shut down by itself (a close that timed out and forced the exit, or an exit before the process drained), or its exit code or end state does not match the test results. A run with a failed test must exit with code 1 and a green run with 0. A hook failed when vitest reported its start (`onHookStart`) and never its end (`onHookEnd`); a test or suite that skipped itself does not count. The replay reads each run through `scripts/defects/replay-reporter.mjs`, which keeps all of these. It writes the report when the run ends, then writes it again on the process `exit` event with a `closed` record: whether the process drained by itself (`beforeExit`), whether vitest forced its exit (`onProcessTimeout`), and each error vitest logged after the report and each uncaught exception and unhandled rejection up to the exit. A setup error prints as `PATCH ERROR`, `BUILD ERROR` or `SETUP ERROR`, apart from FAIL, and never counts as proved. In each run the replay rewrites the pinned test in its copy, so that the function body runs inside `__replayWrap` from `scripts/defects/replay-wrap.mjs`. The wrapper writes the row and the message of anything the body throws to a side file, then throws it again. The parameters stay as written, so fixtures resolve as before, and the owner file gets its own text back after the run. The plant counts only when the side file holds a throw from the body, vitest shows that the pinned test failed with exactly one error, and that error has the same message, which holds the `failure` text. A failure from a hook, a hook cleanup, an `aroundEach`, an `onTestFinished` callback, a fixture or a timeout never counts: the body did not throw it. A failed hook of the pinned test is a setup error in every phase. Each run passes `--retry=0`, and a test that still ran more than once (a retry set by a describe block or a tag, or a repeat) is a setup error, so a hook that fails once and then passes cannot hide. A pinned test that fails any other way prints as `OTHER FAILURE` with the first line of its message, and never counts either. A plant that leaves the pinned test green is `stuck`, even when another test in the file fails. The clean and restore phases fail on any failed test in the owner file. A skipped pinned test is a setup error; another test the file skips on purpose (`it.skip`, `skipIf`, `ctx.skip()`, `it.todo`), such as one that cannot run on Windows or as root, does not count.

Exit code: 0 when every row is proved, 1 when a row is stuck or not proved, 2 on a setup error.

`--write` moves each row along the edges above: written to red to proved, written to stuck, and stuck back through written to proved. It leaves the file alone when no edge leads there: a proved row never goes to stuck. It writes the file in the layout `oxfmt` keeps, so a replay leaves no formatting diff.

## A stuck row

Never weaken the plant to make the test fail. Rewrite the test so it fails with the plant (`stuck` to `written`), or record `noprop` with the example test that covers the behaviour and the reason no property can say it.
