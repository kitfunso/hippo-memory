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
