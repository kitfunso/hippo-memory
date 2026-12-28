# AGENTS.md - Hippo

## Project
- `hippo-memory`, a TypeScript memory system and CLI with UI, integrations, benchmarks, and evaluation harnesses.
- Read `README.md`, `PLAN.md`, `ROADMAP.md`, and relevant docs before broad product or architecture changes.
- Work plane boundary: `docs/plans/2026-09-12-work-plane-boundary.md` (ROADMAP Part VII, Track W, W0).

## Commands
```bash
npm run build
npm test
npm run test:eval   # the eight slow token-eval harness tests, which npm test skips; --project codex runs the four Codex ones
npm run build:ui
npm run build:all
npm run smoke:pack
npm run smoke:openclaw-install
```
Once per clone (a full clone with tags): `git config core.hooksPath scripts/git-hooks`; the pre-push hook then runs the ci.yml checks job and the build.

## Rules
- Preserve public CLI and package APIs unless the user asks for a breaking change.
- Document public APIs with JSDoc.
- Prefer focused tests in `tests/` or nearby integration/eval harnesses before changing memory behavior.
- Name a new test file after the behaviour it pins, not the ticket (`store-stats-concurrency.test.ts`, not `a7-t3.test.ts`). Seed test stores through `makeRoot` or `makeStore`, `createMemory` and `writeEntry`; write raw SQL only when the test is about SQL. `makeRoot` copies a store migrated once per run, so call `initStore` only to test a migration or a first open.
- A test that starts a child process ends in `.process.test.ts`; one that starts only the HTTP server or a worker thread ends in `.server.test.ts`. Both get 30 s and the rest 5 s; `scripts/checks/check-test-env.mjs` fails a name that does not match.
- A new test file needs a contract with no owner file: find the owner and add a row first.
- One owner per contract at the strongest boundary, with one wire-up row per other transport; a test written to carry a refactor is deleted by the PR that lands it.
- No production export for a test; seed helpers live in `tests/_helpers`.
- Do not commit generated `dist/` or UI build output unless the repo expects it for a release.
- `bin/hippo.js` runs `dist/bundle`, which only `npm run build` makes. After `tsc` or `tsc --watch`, run `npm run build` before you run bin, or bin runs the old bundle beside new dist workers.
- A PR that touches `src/` and has a title or a commit title that starts with `fix` adds a row to `tests/property/defect-ledger.json`, or its changelog note holds `No ledger row: <reason>`; CI refuses the PR without one.
- A PR's changelog entry goes in its own `changelog.d/<branch-with-dashes>.md`, never in `CHANGELOG.md`; the release commit folds them in (`changelog.d/README.md`).
- After you merge master into a branch, run `npm ci` if package-lock.json changed, and run `npm run fmt` before you commit.
- Open the PR, not as a draft, when its final review starts, and push each review fix to it. When review ends, arm the merge and move on: `gh pr merge <n> --auto --squash --match-head-commit <sha>`. Never arm it before review ends, since arming is what starts CI.
- An unarmed PR runs no CI. Arming it starts `pr.yml`, which runs the `pull_request` legs of `ci.yml` (`scripts/ci/ci-legs.json`) on the PR merged into master; `ci / ci-ok` is master's one required check, and auto-merge lands the PR when it passes. The lander, a queue on the maintainer's PC, runs no tests: it updates the oldest armed PR when master has moved. Do not wait for checks on a PR.
- The site in `website/` has its own rules, in `website/AGENTS.md`: read them before a change there.
- CI fails when any oxlint rule's hit count, or the count of `oxlint-disable` and `eslint-disable` comments that name it, rises above `.oxlint-baseline.json`. Fix new hits in the files you touch; after clearing old ones, `node scripts/checks/check-lint-ratchet.mjs --update` and commit the lower baseline.
- Comments say why, in one line. Ticket codes, versions, reviewer notes and dates go to docs or the git log; CI fails when a file's count of them rises above `.comment-history-baseline.json`. After rewriting old ones, `node scripts/checks/check-comment-history.mjs --update` and commit the lower baseline.
- No `src/` or test file over 800 lines, no `src/` function over 50 lines (80 in `scripts/`) and no function over 5 positional parameters: oxlint's `max-lines`, `max-lines-per-function` and `max-params` hold them through the lint ratchet. No new `src/` line over 120 characters: `node scripts/checks/check-long-lines.mjs`, with `--update` after removing old ones.
- An eval that reads host transcripts (`~/.claude/projects/*.jsonl`) copies its corpus outside the repo at registration and names the copy in the prereg: Claude Code deletes sessions after 30 days by default, so a live-path corpus cannot be re-run.
- Use Hippo memory commands when useful, but do not store secrets.
- The `compactions` table is one record per Claude Code compaction, not a memory row: recall, FTS, context and sleep's memory passes never read it. Memories saved from a compaction carry the `compaction-memory` tag and a `compaction:` source and fade like any other memory; a restated item is skipped, and another session's restatement strengthens the row it repeats. The keep rule (`KEEP_PAIRS` in `src/base/memory/memory.ts`) covers imported agent memories only and needs tag and source both; `canAutoDelete` and `AUTO_DELETABLE_SQL` (`src/store/rule-sql.ts`) must change together. No automatic pass (sleep, dedupe, audit) deletes a memory that backs an object: `AUTOMATIC_DELETE_SQL` in `src/store/delete-and-batch.ts` checks every table in `MEMORY_BACKED_TABLES`.

## Test gates

Gates are the few checks that guard a whole class of failure. No prune, speed-up or test-tier change may delete, skip or weaken a gate. Only Keith adds or removes one.

- `tests/property/defect-ledger.json` and `scripts/defects/replay.mjs`: guards every real past bug in the ledger. Each `proved` row names the test that fails when its bug is planted back; that test is a gate too.
- `tests/api/api-tenant-isolation.process.test.ts`, `tests/mcp/mcp-tenant-isolation.test.ts` and `scripts/checks/check-store-port.mjs`: guards tenant and client isolation. No caller reaches another tenant's rows over HTTP or MCP, and every store port method takes a tenant.
- `tests/core/llm-egress-redaction.test.ts`: guards user data leaving the box. Every LLM, reranker and embedder call scrubs secrets first; it came with fix 3e0733dba (#225).
- `tests/core/sleep-never-deletes-raw-or-pinned.test.ts`: guards data loss. No automatic pass deletes a raw or pinned memory; it came with fix eef9bfa0d (#218).
- `tests/db/db-binary-guard.test.ts` and `scripts/checks/check-expiring-keys-floor.mjs`: guards schema compatibility. An older binary never migrates or misreads a store that a newer one moved on; the test came with fix 6ce7e4dac (#221).
- `tests/mcp/mcp-read-tools-golden.test.ts` and `tests/store/recall-surface-snapshot.server.test.ts`: guards the public contract of the MCP tools and the recall output that CLI, HTTP and MCP share.
- `scripts/smoke-pack.mjs` (`npm run smoke:pack`) and `tests/surface/bundle.process.test.ts`: guards the release. The packed npm tarball installs, and its `hippo` CLI runs the core commands from the bundle.

Test intake: a feature slice adds one test file, and each test guards one named result. Variants of one rule go in one table test (`it.each`), not near-copies. A bug fix adds one test that fails without the fix.

## Never Do
- Never store secrets, API keys, tokens, raw private emails, or sensitive personal data in Hippo memories.
- Never break the public `hippo` CLI command names without a migration path.
- Never auto-graduate long-term lessons without evidence and rationale.
- Never delete memory history when archiving or weakening would preserve recoverability.
- Never ship release changes without `npm run build:all`.

<!-- hippo:start -->
## Project Memory (Hippo)

When Hippo's prompt hook is installed, it injects pinned rules and the
memories that match each prompt, so never load them yourself. If no hippo
memory block has appeared in this session, run this at the start of a task
and read the output before writing any code:
```bash
hippo context --auto --budget 1500
```

On errors or unexpected behaviour, record it right then, while you work,
never as a closing step:
```bash
hippo remember "<description of what went wrong>" --error
```

When you learn something that should outlive this session (a decision and
its reason, a user preference, a lesson), record it right then, while you
work, never as a closing step. Leave out secrets and personal details:
```bash
hippo remember "<what you learned and why>"
```

When Hippo's Codex wrapper is installed, session-end capture runs automatically.
If the wrapper is not installed, capture a brief summary manually:
```bash
echo '<decisions, errors, lessons: 2-5 bullets>' | hippo capture --stdin
```
<!-- hippo:end -->
