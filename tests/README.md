# Tests

Run one file: `npx vitest run tests/store/memory-columns.test.ts`. Never run the bare suite on a small box.

## What vitest.config.ts isolates

`isolateTestEnvironment()` runs once at module load, before any worker starts. A test never touches your real data.

- `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA` and `HIPPO_HOME` point at fresh temp folders, so `hippo init` cannot import your own agent memories.
- `TMP`, `TEMP` and `TMPDIR` point at one run folder. `tests/_real-store-guard.ts` fails the run if a real `.hippo` changed, then removes the folder.
- The agent-home variables (`CODEX_HOME`, `CLAUDE_CONFIG_DIR` and the rest) and every name in `scripts/lib/test-env-scrub.mjs` are blanked. A real key would bill you.
- `HIPPO_SKIP_SCHEDULE=1` keeps tests away from `schtasks` and `crontab`.
- `tests/_unstub-envs.ts` runs `vi.unstubAllEnvs()` after every test, so a file never needs its own, and it also runs when a file's own `afterEach` throws (an `onTestFinished` hook from the same file). A stub made once in `beforeAll` is gone after the first test: call `restubBeforeEach(...names)` from `tests/_helpers/restub-before-each.ts` right after that `beforeAll`, or stub in `beforeEach`. A stub that `beforeAll` sets and unstubs in the same hook is fine. `scripts/checks/check-test-env.mjs` fails any other stub made once.

## Projects

The file name picks the project and its timeout: `*.test.ts` is `unit` (5 s), `*.process.test.ts` and `*.server.test.ts` start a child, the server or a worker (30 s, need `npm run build`), `*.slow.test.ts` gets 180 s. `scripts/checks/check-test-env.mjs` fails a name that does not match.

## Shards

`--shard=N/M` splits the files by the times in `tests/timings.json`, longest first (`tests/_time-shards.ts`, `scripts/ci/assign-shards.mjs`); a file with no timing weighs the median. A file's time is its environment setup, prepare, collect, setup and test time. The `coverage` job in CI merges the shard blobs with `scripts/ci/timings-reporter.mjs`, which writes `.vitest/timings.json`, and uploads it as the `test-timings` artifact. Refresh the committed file from a green run on a full suite: `dir=$(mktemp -d) && gh run download <run id> -n test-timings -D "$dir" && cp "$dir/timings.json" tests/timings.json && rm -r "$dir"`. Merge blobs from a CI run only in the CI checkout path (the reporter keys files by their path under the Vitest root). A run of part of the suite writes a partial file, so refresh from a full one. With `TIMINGS_SHARDS=<count>` set, the reporter also prints the shard totals and slowest over mean that the run's own files and times predict. `scripts/ci/check-shards.mjs` fails the `coverage` job when a shard reported no blob or no time before the merge, and prints the measured shard times as a report only: they vary by runner, up to 1.26 times the mean on green master runs. After the `test-timings` artifact uploads, `scripts/ci/check-timings.mjs` fails the job when a test file that `vitest list --filesOnly` shows has no time in `tests/timings.json` (a new test file needs its time: download that artifact from the failed run with `dir=$(mktemp -d) && gh run download <run id> -n test-timings -D "$dir" && cp "$dir/timings.json" tests/timings.json`), or when the shards that file predicts put more than 1.15 times the mean on the slowest one. The token-eval shards (`vitest.eval.config.ts`) use vitest's own count-based split, since no eval file has a time.

## CI jobs by event

A push to master, a release tag, the nightly schedule (`nightly.yml`) and a `rehearse-*` tag (`release-rehearsal.yml`) run every job of `ci.yml` and `token-eval.yml`. A called workflow sees the event of its caller, so `npm-publish.yml` needs no input to run them all.

A PR runs less. It has no node-floor, no macOS or Windows suite, no Windows token-eval job and no Windows hermes job. It has one Windows lane instead: `windows-pr` runs the test files in `scripts/ci/windows-owners.json`, each with a one-word reason. A PR that touches the hook installer (`hooks-install`, `init.ts`), the hook launcher or the hook scripts also runs `token-eval-hooks-windows.yml`. That lane runs only the cases in `scripts/ci/hook-harness-cases.json` (a real `hippo init` plus import, and the check that init and hooks leave the operator home alone). The rest of the Windows harness runs in the full matrix.

The micro-eval job runs on a PR only when the `paths` job says so: a changed lockfile, migration or `ci.yml`, a changed file in the micro-eval load trace (`node scripts/ci/micro-eval-trace.mjs` prints it), or a file added, removed or renamed in a traced folder. A file the PR deletes or renames counts when the trace of the base commit held it, because the PR checkout no longer has it. The trace takes the `run` value of each step from the YAML parser (so the `paths` job runs `npm ci --ignore-scripts` first) and reads every command in it, with entry paths made repo-relative (`./scripts/x.mjs` is `scripts/x.mjs`). A command it cannot trace (`bash x.sh`, a missing test file, `node --test`, `node -e`) makes the job run. If `paths` cannot read the diff or a trace, the job runs.

`node scripts/ci/job-graph.mjs [--event <event>] [--workflow <file>] [--json]` prints the jobs for each event. A `?` after a name marks a job that runs only if a condition holds that the file cannot decide. `tests/scripts/ci-job-graph.test.ts` pins the lists.

`job-graph.mjs` reads only the constructs the workflows use and throws, with the workflow file and the job name, on any other, so a GitHub rule it does not model stops the run and is never guessed. To use a new construct, teach the script and add a case to the test in the same PR. It reads:

- Triggers: `push` with a `branches` or `tags` filter, `pull_request`, `schedule` and `workflow_call`. A `paths` filter is not read, so a PR lists the job whatever it touches.
- `if`: `==`, `!=`, `&&`, `||`, `!`, parentheses, and string, number, `true`, `false` and `null` literals. It reads `github.event_name`, `always()`, `success()`, `failure()`, `cancelled()` and `fromJSON()`. A value only the run knows (`failure()` after a job that can run, `cancelled()`, `github.ref`, `needs.<job>.result` and `needs.<job>.outputs.<name>` of a job in the job's own `needs`) gives the job a `?`, and so does `fromJSON()` of such a value. Each value carries three facts: the value (known or unknown), its truthiness (true, false or unknown) and whether evaluating it can fail. `==` and `!=` between known values follow GitHub: strings compare without case, and values of different types become numbers (`null`, `false` and `''` are 0, `true` is 1, a string that is not a number is NaN, and NaN equals nothing), so `null == false` and `'' == 0` hold and `'true' == true` does not; a padded string or `Infinity` against another type gives a `?`. A comparison or `fromJSON()` that reads an unknown value is unknown, so `(fromJSON(needs.a.outputs.mode) || 'off') == 'off'` gets a `?`. `||` and `&&` short-circuit on truthiness: `true || unknown`, `unknown || true`, `false && unknown` and `unknown && false` are decided whatever the unknown value is, so such an `if` drops the `?` (`needs.a.outputs.mode || true` runs, `needs.a.outputs.mode && false` is dropped, `!(needs.a.outputs.mode || true) == null` runs). `fromJSON()` of an unknown value can fail on bad JSON, and Actions evaluates the left operand first, so a job keeps its `?` whenever such a call is evaluated: `fromJSON(needs.a.outputs.mode) || true` has a `?`, and `true || fromJSON(needs.a.outputs.mode)` does not, because the call is skipped. The `?` of a job comes only from the truthiness of its whole `if` and from a call that can fail: `failure() || github.event_name == 'push'` is certain on a push, where `failure()` is false, and `!cancelled() && github.event_name == 'pull_request'` is dropped on a push. `fromJSON()` with any other number of arguments is an error.
- `name`: plain text and `${{ matrix.<key> }}` (a dotted path such as `matrix.part.name` reaches into a map value), and nothing else. An operator, a function, `github.*`, `needs.*` or `steps.*` in a name is an error, so a value that only the run knows never turns into a guess.
- `strategy`: only `fail-fast` and `matrix`. Each axis, `include` and `exclude` is a literal list, or `${{ fromJSON(github.event_name == '<event>' [&& github.base_ref == '<branch>'] && '<json>' || '<json>') }}`, and nothing else. The graph reads a PR as a PR into `master`, so in the PR event the first list holds only when the base clause is absent or names `master`, and in any other event that the first clause names it holds only when the base clause is absent or names the empty string; any other expression, also one inside a literal list, is an error. An axis is a non-empty list. `include` and `exclude` are lists of maps, and a key that is present with no value or with null is an error (an absent key is an empty list). A matrix that leaves no job is an error. A matrix job without a `name` needs plain values. A job that its `if`, its `needs` or its caller skips in an event is not expanded in that event, and the list a `fromJSON` axis, `include` or `exclude` returns there is not decoded, so an axis that is empty or `null` there does not stop the graph. Its `name`, `strategy` keys, axes, `include` and `exclude` are still checked for the forms above.
- `uses`: `./.github/workflows/<file>` of a file that exists. `needs`: a job id or a list of job ids of the same file.

`release-rehearsal.yml` ends with `node scripts/ci/job-graph.mjs --workflow release-rehearsal.yml --check-run <jobs.jsonl>`. It compares the jobs the API lists for the run with `scripts/ci/full-matrix.json`, a checked-in list of the job names. It does not read the conditions of the workflow, so a Windows suite that a bad `if` skips fails the rehearsal. A test pins the list to the job graph of a tag. When a workflow gains or loses a job, change `full-matrix.json` in the same PR. The `ci-ok` gate reads `scripts/ci/ci-legs.json`, the legs of `ci.yml` that each event always runs; a test pins it to the job graph, so change it in the same PR too. The gate job is named `ci-ok (pull_request)` only on a PR into `master`, and `ci-ok (other)` on a PR into another branch, a push or a called run, so only a PR into exactly `master` can pass the check that branch protection requires (a PR into a branch named `Master` gets the name from the case-insensitive matrix, but its gate fails). Its first step picks the gate commit with an exact, case-sensitive compare: the base commit on a PR into `master`, else `master` on any other PR, else the commit of the run. So a change to `ci-gate.mjs` or `ci-legs.json` does not judge itself, and the gate fails its own run when it carries the PR name on a PR into any other branch. The `ci-ok` job in `ci.yml` still comes from the PR. Each `ci.yml` job is named `<id>` or `<id> (<matrix values>)`: the gate finds the legs of a job by that name, and a test pins it. A PR that removes a `ci.yml` job or leg therefore fails `ci-ok`. Merge it with `gh pr merge --admin` only when each `ci-ok` error names a job or leg that the PR removes on purpose and every other check passed.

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

`tests/surface/surface-snapshot.process.test.ts` pins what a caller can see: each CLI verb with its aliases and its flags by kind (switch, value, number, list), each `/v1` and host HTTP route without its handler, each MCP tool with its input schema, and the names each `package.json` exports entry loads from the tarball. The tarball comes from `scripts/lib/pack-install.mjs`, which packs it and extracts it with `tar`; `npm run smoke:pack` installs the same tarball with npm. The global `--help` and `--version` stay with `cli-help` and `cli-version`, and type-level exports stay with `api/hippo-memory.api.txt`. A switch that becomes a valued flag, a renamed route and a removed export each fail it. Behaviour stays with the owner tests.

To change the surface on purpose, run `npm run build`, then `npx vitest run tests/surface -u`, and read the snapshot diff before you commit it: every changed line is a change a caller will see.

## Rule tests that scan the tree

`tests/scripts/*` read the source and test trees and fail on a shape: elapsed-time bounds, floating promises, caught-error logs, row casts, fallback sites, em dashes, long lines, comment history, test env names, store-port use, test-only exports, stale-tier writes, shipped hook block hashes. They import no changed file, so run all of them after any edit under `src` or `tests`.
