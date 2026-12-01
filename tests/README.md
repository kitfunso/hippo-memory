# Tests

Run one file: `npx vitest run tests/store/memory-columns.test.ts`. Never run the bare suite on a small box.

## What vitest.config.ts isolates

`isolateTestEnvironment()` runs once at module load, before any worker starts. A test never touches your real data.

- `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA` and `HIPPO_HOME` point at fresh temp folders, so `hippo init` cannot import your own agent memories.
- `TMP`, `TEMP` and `TMPDIR` point at one run folder. `tests/_real-store-guard.ts` fails the run if a real `.hippo` changed, then removes the folder.
- The agent-home variables (`CODEX_HOME`, `CLAUDE_CONFIG_DIR` and the rest) and every name in `scripts/lib/test-env-scrub.mjs` are blanked. A real key would bill you.
- `HIPPO_SKIP_SCHEDULE=1` keeps tests away from `schtasks` and `crontab`.

## Projects

The file name picks the project and its timeout: `*.test.ts` is `unit` (5 s), `*.process.test.ts` and `*.server.test.ts` start a child, the server or a worker (30 s, need `npm run build`), `*.slow.test.ts` gets 180 s. `scripts/checks/check-test-env.mjs` fails a name that does not match.

## Shards

`--shard=N/M` splits the files by the times in `tests/timings.json`, longest first (`tests/_time-shards.ts`, `scripts/ci/assign-shards.mjs`); a file with no timing weighs the median. A file's time is its environment setup, prepare, collect, setup and test time. The `coverage` job in CI merges the shard blobs with `scripts/ci/timings-reporter.mjs`, which writes `.vitest/timings.json`, and uploads it as the `test-timings` artifact. Refresh the committed file from a green run on a full suite: `gh run download <run id> -n test-timings -D tests`. Merge blobs from a CI run only in the CI checkout path (the reporter keys files by their path under the Vitest root). A run of part of the suite writes a partial file, so refresh from a full one. With `TIMINGS_SHARDS=<count>` set, the reporter also prints the shard totals and slowest over mean that the run's own files and times predict. `scripts/ci/check-shards.mjs` fails the `coverage` job when a shard reported no blob or no time before the merge, and prints the measured shard times as a report only: they vary by runner, up to 1.26 times the mean on green master runs. After the `test-timings` artifact uploads, `scripts/ci/check-timings.mjs` fails the job when a test file that `vitest list --filesOnly` shows has no time in `tests/timings.json` (a new test file needs its time: download that artifact from the failed run with `gh run download <run id> -n test-timings -D tests`), or when the shards that file predicts put more than 1.15 times the mean on the slowest one. The token-eval shards (`vitest.eval.config.ts`) use vitest's own count-based split, since no eval file has a time.

## CI jobs by event

A push to master, a release tag, the nightly schedule (`nightly.yml`) and a `rehearse-*` tag (`release-rehearsal.yml`) run every job of `ci.yml` and `token-eval.yml`. A called workflow sees the event of its caller, so `npm-publish.yml` needs no input to run them all.

A PR runs less. It has no node-floor, no macOS or Windows suite, no Windows token-eval job and no Windows hermes job. It has one Windows lane instead: `windows-pr` runs the test files in `scripts/ci/windows-owners.json`, each with a one-word reason. The Windows hooks lane (`token-eval-hooks-windows.yml`) runs only the cases in `scripts/ci/hook-harness-cases.json` (a real `hippo init` plus import, the check that init and hooks leave the operator home alone, and the two Windows-only cases of the homes test). The rest of the Windows harness runs in the full matrix.

The micro-eval job and `token-eval.yml` run on every PR and push, and `token-eval-hooks-windows.yml` on every PR (a push runs the Windows shards of `token-eval.yml`). None of the three has a `paths` or `paths-ignore` filter, and no job or step in them has an `if`, except the Linux and Windows temp-dir checks of `token-eval.yml`. A new `if` fails the test until someone reviews it and adds it to the allowed list in the test, as the whole step: its job, its unique `id`, its exact `if` and its exact `run` text (or `uses` and `with`), with no other key. The same text on the Vitest step fails, a step that takes the name of an approved one fails, and so does any change to an approved step, such as an added command in its `run` text: the test names the step. It also fails when an approved id is missing or appears twice. The list is compared as exact YAML values, so `if: false` fails too, and the check follows the `needs` chain of the micro-eval job to its end. Two tests in `tests/scripts/eval-workflows-run-on-every-change.test.ts` pin both rules. A filter needs a proof that no job reads a skipped file, and a static trace of the commands cannot give one: each review round found a read it missed (script arguments, `--flag=value`, `working-directory`, `defaults`, lifecycle scripts). The last list also saved nothing, since it skipped none of the last 50 merged PRs. Do not add a filter or a changed-file condition to these three.

`node scripts/ci/job-graph.mjs [--event <event>] [--workflow <file>] [--json]` prints the jobs for each event. A `?` after a name marks a job that runs only if a condition holds that the file cannot decide. `tests/scripts/ci-job-graph.test.ts` pins the lists.

`job-graph.mjs` reads only the constructs the workflows use and throws, with the workflow file and the job name, on any other, so a GitHub rule it does not model stops the run and is never guessed. To use a new construct, teach the script and add a case to the test in the same PR. It reads:

- Triggers: `push` with a `branches` or `tags` filter, `pull_request`, `schedule` and `workflow_call`. A `paths` filter is not read, so a PR lists the job whatever it touches.
- `if`: `==`, `!=`, `&&`, `||`, `!`, parentheses, and string, number, `true`, `false` and `null` literals. It reads `github.event_name`, `always()`, `success()`, `failure()`, `cancelled()` and `fromJSON()`. A value only the run knows (`failure()` after a job that can run, `cancelled()`, `github.ref`, `needs.<job>.result` and `needs.<job>.outputs.<name>` of a job in the job's own `needs`) gives the job a `?`.
- `name`: plain text and `${{ matrix.<key> }}` (a dotted path such as `matrix.part.name` reaches into a map value), and nothing else. An operator, a function, `github.*`, `needs.*` or `steps.*` in a name is an error, so a value that only the run knows never turns into a guess.
- `strategy`: only `fail-fast` and `matrix`. Each axis, `include` and `exclude` is a literal list, or `${{ fromJSON(github.event_name == '<event>' && '<json>' || '<json>') }}`, and nothing else; any other expression, also one inside a literal list, is an error. An axis is a non-empty list. `include` and `exclude` are lists of maps, and a key that is present with no value or with null is an error (an absent key is an empty list). A matrix that leaves no job is an error. A matrix job without a `name` needs plain values. A job that its `if`, its `needs` or its caller skips in an event is not expanded in that event, and the list a `fromJSON` axis, `include` or `exclude` returns there is not decoded, so an axis that is empty or `null` there does not stop the graph. Its `name`, `strategy` keys, axes, `include` and `exclude` are still checked for the forms above.
- `uses`: `./.github/workflows/<file>` of a file that exists. `needs`: a job id or a list of job ids of the same file.

`release-rehearsal.yml` ends with `node scripts/ci/job-graph.mjs --workflow release-rehearsal.yml --check-run <jobs.jsonl>`. It compares the jobs the API lists for the run with `scripts/ci/full-matrix.json`, a checked-in list of the 39 job names. It does not read the conditions of the workflow, so a Windows suite that a bad `if` skips fails the rehearsal. A test pins the list to the job graph of a tag. When a workflow gains or loses a job, change `full-matrix.json` in the same PR.

## Make a store

- `makeRoot(label)` in `tests/_helpers/make-root.ts` gives a migrated store root in a temp folder, removed after the file. `makeStore(label)` gives a project folder with `.hippo` inside. `openStoreAt(root)` opens it.
- `initTestStore(root)` copies the run's migrated template instead of migrating again.
- `sessionPerTest()` gives each test one set of store handles, as one CLI command has.

## Helpers most tests use

- `runCliAs` (`run-cli-as.ts`) runs `hippo <args>` in this process with a child's cwd, env and stdin.
- `waitFor` (`wait-for.ts`) polls for a condition and names it in the timeout error.
- `count-statements.ts` counts SQL statements, so a test pins growth without a clock.
- `partialFake<Real>()({ ... })` (`partial-fake.ts`) types a partial store, port or context against the real type. Use it, not `as never`.
- `stubExit()` (`process-stubs.ts`) makes `process.exit` return.

## Order events with a signal, never a pause

A test that needs event A before event B waits for a signal that A happened: a promise a spy resolves, or a latch. No `setTimeout` to order events, and no timing upper bounds (`tests/scripts/elapsed-time-upper-bounds.test.ts`).

## Process tests

A `*.process.test.ts` spawns `node dist/...` through `tests/_helpers/spawn-hippo.ts`, so it needs a fresh build. Children get the isolated env above. Coverage does not count their lines.

## Surface snapshot

`tests/surface/surface-snapshot.process.test.ts` pins what a caller can see: each CLI verb with its aliases and its flags by kind (switch, value, number, list), each `/v1` and host HTTP route without its handler, each MCP tool with its input schema, and the names each `package.json` exports entry loads from the tarball. The tarball comes from `scripts/lib/pack-install.mjs`, the pack and install code `npm run smoke:pack` also uses. The global `--help` and `--version` stay with `cli-help` and `cli-version`, and type-level exports stay with `api/hippo-memory.api.txt`. A switch that becomes a valued flag, a renamed route and a removed export each fail it. Behaviour stays with the owner tests.

To change the surface on purpose, run `npm run build`, then `npx vitest run tests/surface -u`, and read the snapshot diff before you commit it: every changed line is a change a caller will see.

## Rule tests that scan the tree

`tests/scripts/*` read the source and test trees and fail on a shape: elapsed-time bounds, floating promises, caught-error logs, row casts, fallback sites, em dashes, long lines, comment history, test env names, store-port use, test-only exports, stale-tier writes, shipped hook block hashes. They import no changed file, so run all of them after any edit under `src` or `tests`.
