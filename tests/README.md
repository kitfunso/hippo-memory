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

`--shard=N/M` splits the files by the times in `tests/timings.json`, longest first (`tests/_time-shards.ts`, `scripts/ci/assign-shards.mjs`); a file with no timing weighs the median. A file's time is its environment setup, prepare, collect, setup and test time. The `coverage` job in CI merges the shard blobs with `scripts/ci/timings-reporter.mjs`, which writes `.vitest/timings.json`, and uploads it as the `test-timings` artifact. Refresh the committed file from a green run on a full suite: `gh run download <run id> -n test-timings -D tests`. Merge blobs from a CI run only in the CI checkout path (the reporter keys files by their path under the Vitest root). A run of part of the suite writes a partial file, so refresh from a full one. With `TIMINGS_SHARDS=<count>` set, the reporter also prints the shard totals and slowest over mean that the run's own files and times predict.

## CI jobs by event

A push to master, a release tag, the nightly schedule (`nightly.yml`) and a `rehearse-*` tag (`release-rehearsal.yml`) run every job of `ci.yml` and `token-eval.yml`. A called workflow sees the event of its caller, so `npm-publish.yml` needs no input to run them all.

A PR runs less. It has no node-floor, no macOS or Windows suite, no Windows token-eval job and no Windows hermes job. It has one Windows lane instead: `windows-pr` runs the test files in `scripts/ci/windows-owners.json`, each with a one-word reason. A PR that touches `src`, `bin`, the hook scripts, the harness (`scripts/token-eval`, its tests and fixtures) or a file `npm run build` reads also runs `token-eval-hooks-windows.yml`. That lane runs only the cases in `scripts/ci/hook-harness-cases.json` (a real `hippo init` plus import, the check that init and hooks leave the operator home alone, and the two Windows-only cases of the homes test). `tests/scripts/workflow-path-filters.process.test.ts` fails when a file those tests load, or a `src` file that the built `hippo init`, `import --agents` or `context` loads (read with a module load recorder), matches no `paths:` glob of this workflow or of `token-eval.yml`. The test takes the build files from `buildInputs` in `scripts/ci/micro-eval-trace.mjs`, which reads the `build` script of `package.json` and every script it calls, so a new build step needs no hand-kept list: it takes each node script, each tsconfig with the ones it extends, each file `tsc` compiles, and each `package.json` beside or above a compiled file (its `type` sets the emit format). A step it cannot read stays untraced, and the test fails. The rest of the Windows harness runs in the full matrix.

The micro-eval job runs on a PR only when the `paths` job says so: a changed lockfile, migration or `ci.yml`, a changed file in the micro-eval load trace (`node scripts/ci/micro-eval-trace.mjs` prints it), or a file added, removed or renamed in a traced folder. A file the PR deletes or renames counts when the trace of the base commit held it, because the PR checkout no longer has it. The trace takes the `run` value of each step from the YAML parser (so the `paths` job runs `npm ci --ignore-scripts` first) and reads every command in it, with entry paths made repo-relative (`./scripts/x.mjs` is `scripts/x.mjs`, and a step's `working-directory` is applied) and the value of a flag that takes one skipped (`node --import x.mjs app.mjs` traces both files). It reads each file's string literals through the TypeScript parser, so a `//` or `/*` inside a string hides nothing. It follows `.cjs` and `.cts` files and `require()` as well as `import`. The trace also holds the build files from `buildInputs` (the node scripts, tsconfigs, compiled files and `package.json` files that `npm run build` reads), and an unreadable build step makes the job run. A change to `retrieval-paths.mjs`, `micro-eval-trace.mjs` or `scripts/lib/source-text.mjs` makes the job run. A vitest step reads the config in its `working-directory` (`vitest.config.*`, then `vite.config.*`), or the one `--config` names. A command it cannot trace (`bash x.sh`, a missing test file, `node --test` or `npx vitest run` with no test file list, `node -e`, `npx vitest run --root x`) makes the job run, whatever preload or config it names. If `paths` cannot read the diff or a trace, the job runs.

`node scripts/ci/job-graph.mjs [--event <event>] [--workflow <file>] [--json]` prints the jobs for each event. A `?` after a name marks a job that runs only if a condition holds that the file cannot decide. `tests/scripts/ci-job-graph.test.ts` pins the lists.

`release-rehearsal.yml` ends with `node scripts/ci/job-graph.mjs --workflow release-rehearsal.yml --check-run <jobs.jsonl>`. It compares the jobs the API lists for the run with `scripts/ci/full-matrix.json`, a checked-in list of the 40 job names. It does not read the conditions of the workflow, so a Windows suite that a bad `if` skips fails the rehearsal. A test pins the list to the job graph of a tag. When a workflow gains or loses a job, change `full-matrix.json` in the same PR.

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
