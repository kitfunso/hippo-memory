# CI gates

One line per gate. Each runs from the repo root as `node scripts/checks/<name>`.
Each runs in ci.yml, directly or through an `npm run` script that ci.yml runs, unless its line says Publish-only: then `prepublishOnly` runs it. `tests/scripts/check-gates-wired.test.ts` fails on a gate with no caller.

- `check-agent-inventory.mjs`: an agent named in the docs must be in docs/integrations/agent-inventory.json, without an overclaim. It also reports, and never fails on, each website or README agent claim that says more, and each it cannot read.
- `check-audit.mjs`: npm audit finds nothing at moderate or worse in the root or ui/; a dev-only advisory with no patched release may wait in `audit-allowlist.json` until its expiry date.
- `check-caught-error-logs.mjs`: log calls and hook side-log writes inside catch blocks and error listeners per file may fall, never rise.
- `check-cli-start.mjs`: `hippo --version`, `hippo --help` and each CLI verb load no more dist modules than `cli-start-baseline.json` records; a verb counts up to the moment its module loads, in a temp `HIPPO_HOME`. That one file holds the shared core (the modules every verb loaded when it was written), the exact count each verb loads beyond that core, and the names of the modules `--version` and `--help` load. A flag row fails on any module it did not load when the file was written. `--write` is the only writer of the file, so `.oxfmtrc.json` skips it. A verb row counts what the verb loads minus the recorded core, so a module new to the shared path fails every verb that loads it. The failure lists each new module once, with `new in all N verbs` or the verbs that load it. Run `node scripts/checks/check-cli-start.mjs --write` to accept it: that rewrites the whole file from one run, so every row is exact with no free room and two runs write the same bytes. The other choice is to load the module lazily. After you merge master, run `--write` again: two PRs that add different modules write the same count lines, and git merges those lines without error but to the wrong count. A module that no earlier run loaded fails even when a drop left room in its row, for a verb and for a flag. Dropping a module never fails: the check says how many rows load fewer modules than recorded, and which recorded core modules no verb loads. When the check passes it also says that `--write` locks that in; when it fails it does not, because `--write` would accept the failure too. A verb or flag with no row, or a row with no verb, fails. The hook row runs the prompt hook command and fails on a bundle file or a `node:` builtin the file does not record, so a server-only import such as `node:http` cannot slip back onto the hook path. The `shipped` section runs each flag and verb again through `bin/hippo.js`, so through the bundle, and counts the files and `node:` builtins each loads the same way; a verb there stops when its module loads, because the check swaps the `verb` helper in the bundle file that defines it. The hook row seeds its store with embeddings off, so the build never starts or downloads a model. Run after build, which runs it.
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
- `check-lint-ratchet.mjs`: oxlint hits and inline disable comments per rule may fall, never rise; `lint-directives-plugin.mjs` reads the disable comments from oxlint's parse of each file.
- `check-long-lines.mjs`: no src line over 120 characters beyond the baseline.
- `check-manifest-versions.mjs`: every JSON manifest declares the version about to be published.
- `check-migration-clash.mjs`: a migration file a branch adds is not already on origin/master or in an older open PR, so two PRs never claim one version; it skips when gh is missing, not logged in or offline.
- `check-migration-line.mjs`: each migration version is the previous plus one, except the gaps listed for next/3.0. Publish-only: `prepublishOnly` runs it, ci.yml does not.
- `check-open-core.mjs`: a change adds no commercial-only file or identifier to the MIT repo, and no new or changed line anywhere with a path into a person's home folder (`scripts/lib/home-paths.mjs` holds the forms and the allowed names). Its CI job is `open-core`, not `checks`, and the pre-push hook does not run it.
- `check-openclaw-dist.mjs`: each `.ts` openclaw.extensions entry has a compiled dist twin Node imports as ESM.
- `check-readme-npm-window.mjs`: README.md's Comparison and Benchmarks sections end inside the first 64 KB, the part npm keeps and npmjs.com shows.
- `check-repo-size.mjs`: tracked files stay under 200 MiB, since Anthropic's plugin directory refuses a repo over 256 MiB.
- `check-request-path-timing.mjs`: request-path work at 10,000 memories per store stays inside its statement, row and store ceilings.
- `check-roadmap.mjs`: ROADMAP.md holds unique initiative ids, valid references and local anchors.
- `check-row-casts.mjs`: src and tests cast no SQLite read to a row shape nothing proves.
- `check-sqlite-loads.mjs`: src names node:sqlite only in its two loaders.
- `check-store-port.mjs`: the store port keeps its shape rules that no lint rule can follow across files.
- `check-test-env.mjs`: a vi.stubEnv survives to its test, and no test leaves a secret env var set.
- `check-test-only-exports.mjs`: a src export that only a test names is removed or used.
- `check-test-stores.mjs`: a test builds a store through the shared helpers, not by hand.
- `check-tests-pass.mjs`: the test suite passes before `npm publish`. Publish-only: `prepublishOnly` runs it, ci.yml does not.
- `check-token-drift.mjs`: legacy dark-observatory hex codes appear only in the token sources.
