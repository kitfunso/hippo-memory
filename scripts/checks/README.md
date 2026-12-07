# CI gates

One line per gate. Each runs from the repo root as `node scripts/checks/<name>`.
Each runs in ci.yml, directly or through an `npm run` script that ci.yml runs, unless its line says Publish-only: then `prepublishOnly` runs it. `tests/scripts/check-gates-wired.test.ts` fails on a gate with no caller.

- `check-agent-inventory.mjs`: an agent named in the docs must be in docs/integrations/agent-inventory.json, without an overclaim.
- `check-audit.mjs`: npm audit finds nothing at moderate or worse in the root or ui/; a dev-only advisory with no patched release may wait in `audit-allowlist.json` until its expiry date.
- `check-brand-casts.mjs`: no cast, type predicate or explicit call type argument in src outside `src/base/memory/memory-id.ts` targets a type that holds MemoryId at any depth, so `as Row` with an `id: MemoryId` field fails too and only `parseMemoryId` makes one; a MemoryId that only a parameter takes does not count. Known limit: a value typed `any` assigns to MemoryId with no cast, so this check cannot see it.
- `check-caught-error-logs.mjs`: log calls and hook side-log writes inside catch blocks and error listeners per file may fall, never rise.
- `check-cli-start.mjs`: `hippo --version`, `hippo --help` and each CLI verb load no more dist modules than `cli-start-baseline.json` records; a verb counts up to the moment its module loads, in a temp `HIPPO_HOME`. That one file holds the shared core (the modules every verb loaded when it was written), the exact count each verb loads beyond that core, and the names of the modules `--version` and `--help` load. A flag row fails on any module it did not load when the file was written. `--write` is the only writer of the file, so `.oxfmtrc.json` skips it. A verb row counts what the verb loads minus the recorded core, so a module new to the shared path fails every verb that loads it. The failure lists each new module once, with `new in all N verbs` or the verbs that load it. Run `node scripts/checks/check-cli-start.mjs --write` to accept it: that rewrites the whole file from one run, so every row is exact with no free room and two runs write the same bytes. The other choice is to load the module lazily. After you merge master, run `--write` again: two PRs that add different modules write the same count lines, and git merges those lines without error but to the wrong count. A module that no earlier run loaded fails even when a drop left room in its row, for a verb and for a flag. Dropping a module never fails: the check says how many rows load fewer modules than recorded, and which recorded core modules no verb loads. When the check passes it also says that `--write` locks that in; when it fails it does not, because `--write` would accept the failure too. A verb or flag with no row, or a row with no verb, fails. Run after build, which runs it.
- `check-comment-history.mjs`: ticket codes, version tags, dates and plan paths in src comments may fall, never rise.
- `check-dist-imports.mjs`: a script, benchmark, eval or test imports only dist files and names the build still makes.
- `check-dts-diff.mjs`: api/hippo-memory.api.txt lists the published exports; `--write` updates it, `--check` verifies it.
- `check-em-dashes-in-release-notes.mjs`: the CHANGELOG.md entry of the version to publish holds no em dash. Publish-only: `prepublishOnly` runs it, ci.yml does not.
- `check-error-text.mjs`: hand-spelled caught-error text per file may fall, never rise; use errorMessage().
- `check-expiring-keys-floor.mjs`: each store floor constant names a release that ships its schema.
- `check-floating-api.mjs`: src and tests never drop the Promise of an api write function.
- `check-floating-promises.mjs`: a promise call in src is awaited or handled.
- `check-graph-writes.mjs`: only the two graph writers in src/store/sqlite/graph write the graph tables.
- `check-hook-block-hashes.mjs`: each agent's current hook block text has its hash in SHIPPED_HOOK_HASHES; run after build.
- `check-index-access.mjs`: unchecked index reads in src per file may fall, never rise: each tsc error under `noUncheckedIndexedAccess` plus each `x[i]!`, against `.index-access-baseline.json`; `--update` only lowers a count.
- `check-lint-ratchet.mjs`: oxlint hits and inline disable comments per rule may fall, never rise; `lint-directives-plugin.mjs` reads the disable comments from oxlint's parse of each file.
- `check-long-lines.mjs`: no src line over 120 characters beyond the baseline.
- `check-manifest-versions.mjs`: every JSON manifest declares the version about to be published.
- `check-migration-line.mjs`: each migration version is the previous plus one, except the gaps listed for next/3.0. Publish-only: `prepublishOnly` runs it, ci.yml does not.
- `check-open-core.mjs`: a change adds no commercial-only file or identifier to the MIT repo.
- `check-openclaw-dist.mjs`: each `.ts` openclaw.extensions entry has a compiled dist twin Node imports as ESM.
- `check-public-brands.mjs`: no export of a published entry (`dist/index.d.ts`, `dist/server.d.ts`, `dist/entry/*.d.ts`) has a type that holds MemoryId at any depth, a parameter included, so the brand stops at the published port and package users keep `string`; run after build.
- `check-readme-npm-window.mjs`: README.md's Comparison and Benchmarks sections end inside the first 64 KB, the part npm keeps and npmjs.com shows.
- `check-repo-size.mjs`: tracked files stay under 200 MiB, since Anthropic's plugin directory refuses a repo over 256 MiB.
- `check-request-path-timing.mjs`: request-path work at 10,000 memories per store stays inside its statement, row and store ceilings.
- `check-roadmap.mjs`: ROADMAP.md holds unique initiative ids, valid references and local anchors.
- `check-row-casts.mjs`: src and tests cast no SQLite read to a row shape nothing proves.
- `check-sqlite-loads.mjs`: src names node:sqlite only in its two loaders.
- `check-store-port.mjs`: the store port keeps its shape rules that no lint rule can follow across files.
- `check-switch-exhaustive.mjs`: a switch in src on a closed union (literal types or enum members) has a case for each member, and a default on one ends in assertNever; `--report` prints the hits and exits 0.
- `check-test-env.mjs`: a vi.stubEnv survives to its test, and no test leaves a secret env var set.
- `check-test-only-exports.mjs`: a src export that only a test names is removed or used.
- `check-test-stores.mjs`: a test builds a store through the shared helpers, not by hand.
- `check-tests-pass.mjs`: the test suite passes before `npm publish`. Publish-only: `prepublishOnly` runs it, ci.yml does not.
- `check-token-drift.mjs`: legacy dark-observatory hex codes appear only in the token sources.
- `check-update-reasons.mjs`: each UPDATE, DELETE, INSERT OR REPLACE and ON CONFLICT DO UPDATE in src, outside src/db/migrations, has an entry in docs/store-updates.json: an event table that its writer INSERTs into, itself or through the functions it calls, or a one-sentence reason; `--list` shows each write and its key.
