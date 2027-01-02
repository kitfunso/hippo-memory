# Architecture notes

## Layers

Eight layers, lowest first: base (pure helpers, core types, the ports), host (the disk, environment and process reads: config.json, project walks, home folders, atomic writes, child processes), db (SQLite connection and schema), store (code that runs SQL on hippo.db, plus its row shapes, SQL text and adapter), domain (recall, graph, consolidation, hooks), infra (the adapters behind the ports), api (operations over the store), surface (CLI, server, MCP, importers, dashboard).
Domain code gets every model and socket through a port in `src/base/ports`: `EmbedderFor` builds an embedding provider from a config, `Http` sends a request under a timeout policy, `CrossEncoderLoad` loads the reranker's model, and `Llm`, the machine and the git runner do the rest. `src/infra` holds the real ones: the embedding providers and the local embedder, the Transformers.js loaders, `fetchWithRetry`, and the hosted rerankers with their registry and the TypeSafe judge (`src/infra/rerankers`, whose `endpoint.ts` holds the one outbound rule: TypeSafe's address, the pinned Jev model and the bounded, retried post). `src/base/embeddings/local.ts` keeps only the model rules and a package probe that loads nothing, because token-eval scripts import it by its dist path. The layer order in `.dependency-cruiser.cjs` fails a domain file that imports `src/infra`, and the domain rules in `.oxlintrc.json` fail one that imports an adapter module or function by name, or that calls `fetch`.
`src/base` imports no `fs`, `os` or `child_process`; those reads live in `src/host`, and domain and api import host for its types only, getting its answers from the machine port or their caller. The `no-io-below-host` and `host-types-only` rules in `.dependency-cruiser.cjs` hold both lines. A host keeps no module state: the project-walk cache and the sticky shared-store flag live in a `Host` (`src/host/host.ts`) that each root builds and drops with itself (a CLI command through `currentMachine()`, a server runtime, the sleep child, and each SQLite store object through `storeFilesOf`).
The roots wire the real adapters in. Every api `Context` carries them as `ctx.infra`, which its composition root sets. A published entry takes an `EntryContext`, where `infra` is optional, and `withEntryInfra` in `src/surface/entry-infra.ts` fills in the real ports. `ctx.infra` hands api code the context's embedder, and a `ConfiguredFolder` or `globalTarget` carries its `embedderFor`, so a target built from it embeds with no further wiring. Eval and benchmark scripts import the wired `embedAll`, `folderIndex`, `getReranker` and `judgeAll` from `src/entry/eval-scripts.ts`.
The tree shows them: `src/base`, `src/domain` and `src/surface` hold one folder per feature, and `src/db`, `src/store` and `src/api` are one feature each. `src/entry` and the three root files stay at the top of `src` because package.json exports and bin/hippo.js name their dist paths.
A file imports only from its own layer or a lower one. `layers.json` is the map; `.dependency-cruiser.cjs` builds its rules from it, so `npm run check:deps` fails any upward import and any src folder or root file the map does not list. `.dependency-cruiser-cycles.cjs` fails a runtime import cycle between two features or two top folders. The name rules (SQLite words in src/api and src/domain, `requireGroup` in the routes) are oxlint rules in `.oxlintrc.json`.

## Store port

### Async port

node:sqlite is synchronous, and the store port is async so another store can do I/O. Every api function is async and reaches the store through `storeFor(ctx)`, with or without `ctx.store`. `sqliteStore` runs each method's synchronous body when it is called and resolves the result, so an api function's first store call has run by the time the function returns. Recall, remember and context run on the required groups; `OPTIONAL_GROUPS` in `src/base/ports/store.ts` lists the rest, such as `objects`, `quarantine` and `lastRecall`. Each HTTP route, MCP tool and CLI verb that needs one checks for it once at start (`boundGroupRoute` in route-table.ts, `needing` in mcp/request.ts, `assertVerbPorted` in cli/verbs.ts), so no request checks a group, and on a store without it answers `StoreNotPortedError`, a 501. The last recall and its trace sit in the optional `lastRecall` group, which only the sqlite stores have. `scripts/checks/check-floating-api.mjs` fails on any call to an api write function in its `API_WRITES` list whose Promise nothing awaits.

### Where the port lives

The port is `src/base/ports/store.ts`, with its groups in `src/base/ports/store/` and `store-groups.ts`, and its published type entry in `store-index.ts`. It sits in `src/base`, below both layers, so src/domain and the two adapters in src/store import the same port and src/domain imports nothing from src/store (`apart` in `layers.json`).

### What lives in src/store

`src/store` holds two folders: `sqlite/`, the SQLite adapter and its row shapes, SQL text and plumbing, and `rules/`, the rules the adapter shares across files and store-kit exports, which import only `src/base` and each other. Scope predicates, the markdown mirror format, typed-object shapes, embedding providers and hook payload parsing live under `src/base`. The `store-folders` and `store-rules-pure` rules in `.dependency-cruiser.cjs` fail a file anywhere else under `src/store` and a rules file that imports more, so a new pure helper filed there fails CI.

### Read verbs

Each kind of store read has one verb: `read` for what the caller names by id or key (one row or null, or the rows of an id list), `list` for the rows a filter or page picks, `count` for a number or a tally, and `iterate` for a generator; port methods and published names such as `loadAllEntries` keep theirs.

### The SQLite adapter's door

Only the composition root `adapter.root` in `layers.json` imports `src/store/sqlite`, and only through its doors in `adapter.doors`. `src/store/sqlite/index.ts` hands a root `sqliteStore`, `initStore`, `sqliteReach`, `sqliteDashboardReads`, the three request scopes, `tenantOfApiKey` and `sqliteServerRuntime`. That runtime is everything a server serves hippo.db with: the worker store and its executor, the connection held beside it, the global stores, the off-loop fence and the worker counts `/health` reports. Its `close()` closes the held connection last, so that close is SQLite's last. `serve()` and `hippo dashboard` both build one, so neither names the executor or the holder. `src/store/sqlite/fixtures.ts` is the second door, opened only by the `./testing` entry, for the eval kit's seams. A root that imports any other module under `src/store/sqlite` fails CI. The db layer sits behind the same door: `dbReach` in `layers.json` fails any file outside `src/db` and `src/store` that imports `src/db`, so the door re-exports the few db names a root publishes, and an importer gets its batch scope from the root that built its store.

### One adapter, and the port-only run

A layer imports only from its own layer or a lower one, so domain and api reach the store through the port in `src/base/ports` and never through `src/store`. The port is data only: no method takes a function, because a call crosses to a store worker thread and a function cannot go with it (`src/store/sqlite/runtime/worker-ops.ts` names what crosses and which worker runs each method).

`sqliteStore` in `src/store/sqlite` is the one adapter, with one folder for each store group and `runtime/` for the handles, executor and worker, and each store rule is written once, in the SQL or the file that runs it. Store tests call `sqliteStore` over a seeded copy of the two-tenant fixture: `seedTwoTenants` and `runOnFixture` in `tests/_helpers/store-conformance.ts` copy the folder, run a list of calls and return the answers and the audit rows, which a test asserts against literal values. `runStoreConformance` in `src/entry/store-conformance.ts` is the suite an add-on runs on its own store; `tests/_helpers/store-conformance.ts` runs it over `sqliteStore` and the port-only store.

The port-only run is the proof that `serve()` holds for any store. `tests/_helpers/port-only-store.ts` wraps `sqliteStore` without its optional groups and under a kind that is not `'sqlite'`. The server blocks hippo.db opens for any other kind, so a path that skips the port throws. `HIPPO_TEST_STORE=port-only` serves the HTTP and MCP suites on that store, which keeps only the optional groups a suite names in `keep`, so a route or tool that reaches another group answers 501, and the `port-only` job in `.github/workflows/ci.yml` runs them. A test that needs hippo.db's folder skips with its reason in `tests/_helpers/store-switch.ts`.

## Test-only exports

A production export that no other `src/` file names but a test does is a seam added for the test. `scripts/checks/check-test-only-exports.mjs` finds them and fails CI on any of them, with no baseline; exports in a package entry file (derived from `package.json` `exports` and `bin`) are exempt. A test asserts through the path src uses, the helper moves to `tests/_helpers`, or the export gets a production caller.

## src/infra/eval-switches.ts

EVAL-ONLY lifecycle ablation switches. These env flags exist for controlled experiments on hippo's memory-lifecycle mechanisms (the "lifecycle, ablated" paper protocol): each switch neutralizes exactly ONE mechanism so its causal contribution can be measured in isolation.

They are NOT a production configuration surface: there are no config-file equivalents, deliberately (config implies support), they are undocumented in user-facing help, and their semantics may change with the experiment design. With all flags unset, production behavior is unchanged.

Each strength flag becomes a `StrengthModel` value (`src/base/memory/strength.ts`), so `calculateStrength`, `rewardFactor` and the store SQL have no flag branch: decay cuts `decays` and the wrong-mark halvings, recall boost cuts `recallStrengthens`, and the slow outcome channel sets `rewardSlope` and the halvings to 0.

Flags (set to `1` or `true`):

- `HIPPO_ABLATE_DECAY`: the time-decay term becomes 1 in `calculateStrength`.
- `HIPPO_ABLATE_RECALL_BOOST`: full recall-strengthening ablation.
  - `markRetrieved` returns entries UNMUTATED (no clock reset, count or half-life increment); ids stay available so `hippo outcome` attribution keeps working in this arm.
  - Persisting callers (CLI recall, api context, MCP recall/context, consolidation replay) skip their `writeEntry` loops (identical-row writes would still refresh `updated_at`, mirrors and DAG dirty flags).
  - The retrieval-count READ boost becomes 1.
  - Decay anchors at `created` instead of `last_retrieved`, so prior-run clock resets cannot leak in.
  - Physics: `computeMass` ignores the count, and `physicsSearch` recomputes loaded masses LIVE under ablated strength rules (persisted masses embed recall history in their frozen strength component).
  - Replay rehearsal is silenced entirely (it IS strengthening; use config `replay.count=0` to separate replay in unflagged arms).
  - CAVEAT: half_life increments persisted by prior unflagged runs are NOT reconstructed (consolidation legitimately writes half_life too), so ablation arms run on FRESH stores, as the experiment protocol mandates.
- `HIPPO_ABLATE_OUTCOME`: both outcome channels become neutral (`_SLOW` and `_FAST` together). The slow side also silences replay's outcome reward bias (`replayPriority`). NOT gated: the opt-in `recall --value-aware` rerank (an explicit CLI flag that also reads outcome counts); ablated arms must not pass it.
- `HIPPO_ABLATE_OUTCOME_SLOW`: `rewardFactor` becomes 1 (no half-life modulation).
- `HIPPO_ABLATE_OUTCOME_FAST`: `hybridSearch` `outcomeBoost` becomes 1.
- `HIPPO_ABLATE_RECENCY`: the search recency factor becomes 1 (the creation-age multiplier `0.8 + 0.2*exp(-age/30d)`); decay, strengthening and outcomes stay live.
- `HIPPO_EVAL_RECENCY_DAYS`: a positive number replaces the 30-day scale of that recency factor (tuning grids only). Unset, zero, negative or junk values keep 30.
- `HIPPO_FAKE_NOW`: timestamp injected as the default `now` for strength computation and retrieval stamping (simulated-time protocols). It MUST be the exact `Date.toISOString()` form (`YYYY-MM-DDTHH:mm:ss.sssZ`); it is validated by round-trip, so junk, locale dates, non-UTC offsets and rolled-over dates (`2026-02-31`) all fall back to the real clock.

The rankers in `src/domain/search` read none of these. They take the switches as `switches` (`EvalSwitches`, `src/base/memory/eval-switches.ts`) and the clock as `now`. The roots read the environment once: `realInfra` puts `evalSwitches()` on `ctx.infra` for each context, and the `./search` and `./testing` entries and `dist/entry/eval-scripts.js` fill it for a library caller, so a frozen eval that sets a flag still gets it.

Formula notes (load-bearing for the experiments). Ablating decay has TWO intrinsic co-effects, because the unified formula routes other mechanisms THROUGH the decay term. Both are real properties of the architecture, not implementation accidents; experiment analysis must attribute accordingly (the decay-off arm is "decay + its dependents off", see prereg amendment A1):

1. Read-side strengthening flattens: raw = retrievalBoost * emotionalMult >= 1, and the [0,1] clamp caps it at 1.0, so the recall boost can only offset decay, never exceed baseline. (Write-side still runs.)
2. Outcome-slow goes inert: `rewardFactor` only acts by scaling the effective half-life INSIDE the decay exponent; with decay := 1 there is no exponent for it to modulate. Outcome-slow is decay-rate modulation BY DESIGN, so "no decay" necessarily means "no slow channel" (the fast channel in `hybridSearch` is unaffected).

Nothing caches these env vars. The readers here read them on each call, so a test that stubs one sees it at once and resets nothing. `HIPPO_LOSS_AVERSION_RATIO` is a root setting: the CLI, `serve()`, the stdio MCP host, the sleep child and the dashboard read it once when they build their store and hand it down as `lossAversionRatio` (`sqliteStore(root, { lossAversionRatio })`, `evalStoreRules(envLossAversionRatio())`); a library caller passes it the same way.

## src/surface/server/boot.ts

`serve(opts)` boots the HTTP daemon on host:port and writes the local key (`server.key`) and the pidfile under `hippoRoot`. A non-loopback host needs TLS or an explicit cleartext allowance; auth is the same on every bind.

Every `/v1` row in `V1_ROUTES` declares its `auth` need, and dispatch runs that gate before the handler. The auth middleware (`buildContextWithAuth` / `requireAuth`) is checked by every route except `GET /health` and `GET /ready` (public by design, for platform health checks), the two connector webhooks whose rows declare `webhook-signature` (HMAC-gated by their own signing secrets, and 404 when those secrets are unset), and any `publicJson` GET path, which includes the protected-resource metadata path when `oauth` is set.

There is no keyless path. A loopback socket proves nothing: `ssh -L`, `socat` and `kubectl port-forward` deliver remote traffic from loopback with no proxy header. So each start of `serve()` writes a fresh 256-bit local key (`hl_` prefix) to `<hippoRoot>/server.key`, mode 0600, beside the pidfile, and holds only its SHA-256. The CLI and hooks on the machine send `HIPPO_API_KEY` when it is set, else that file's key (`callerKey` in `src/surface/server/local-key.ts`). The local key signs a member of the server's tenant, audited as `localhost:cli`, and is charged by the per-caller limiter like any key. It is checked before the auth-resolver routing, so the secret never reaches resolver code, and the key of an earlier run stops working at the next start. `isLocalCaller` (loopback socket, no proxy header, local Host, not cross-site) is never the auth boundary: it only picks the 401 text, the `/health` body and the `host-admin-local` defence in depth.

With `oauth` set (`src/surface/server/oauth-resource.ts`), `/mcp` is an OAuth 2.1 protected resource and hippo stays the resource server only: the operator's authorization server issues tokens and the `authResolver` checks them. `oauthBoot` checks the setting before the pidfile claim, so a bad one leaves no pidfile. It adds one entry to `publicJsonBodies`: the RFC 9728 document at `/.well-known/oauth-protected-resource` plus the resource's path, which the public JSON path sends as `application/json` with no auth. The root path stays 404, because a client rejects a root document whose `resource` ends in `/mcp`. It also freezes two `WWW-Authenticate` values on the served options (`oauthChallenge`), with and without `error="invalid_token"`. `withOAuthChallenge` adds one to a 401 from the POST /mcp auth check, and `error` only when a Bearer token came, per RFC 6750. A 429 and the resolver's 503 get none. `/mcp/stream` and `/v1` keep a bare 401, because a client that fetches the document from a challenge there would find a different resource. The resource URL is the public URL the operator writes; core never derives it from `Host` or `X-Forwarded-*`.

Tests use `port: 0` to bind an ephemeral port and read the actual port back via `server.address()` after listen.

## The save after each reply

`hippo session-end` closes a chat in one of three ways, and `closeOf` in `src/base/session/capture-contract.ts` picks it from the event, the raw `--runtime` and `--turn`. `full` is a session's end: sleep, capture, digest, handoff. `turn` is a VS Code reply: the same on the new turns, with the sleep only at its threshold. `notes` is a reply in Claude Code, Codex or the Copilot CLI: only what the person typed. The hook hands the value to its detached worker as `--close`.

One worker runs per chat. A request that comes meanwhile waits in `~/.hippo/sessions/<id>.queued`, where the strongest one wins: `full`, then `turn`, then `notes`. The request is written whole and then linked into place, so no reader finds half a word. Without `--runtime`, a VS Code `Stop` payload is a `turn` close. The running worker does it with its own flags, so the reply line and the end line name the same log file.

`turnsToSave` in `src/surface/capture/session-worker.ts` says which turns a close reads. The progress cursor keeps two places: `position`, up to where every turn is read, and `typed`, up to where the typed turns are read. With one place, a reply save would make Codex's save before a compaction skip the words of the agent. A full close moves the cursor too, and reads it after its sleep, because a sleep can merge a note that a reply save wrote, and the text check in the store no longer finds it then. A tail read shifts the turn count and a prompt can repeat, so a place is the first line that matches its id or time and its text: a turn can then be read twice, never skipped. Every close reads its turns in runs that `sessionTail` reads whole (`captureRuns`). A full close and a VS Code reply read only the agent's last 10 replies, so the runs, and with them the model calls, follow the typed turns.

A reply save that worked writes no log line, because the Codex wrapper prints that log at its start. A failed one writes one line and leaves the cursor, so the next close reads the same words.

## A private chat on this machine

A person who asks for privacy in a chat gets the notes of that chat in the own home store, under the name that the home store gives the project. The project's store gets none of them, except what the agent noted in its own memory (below). (On a server, `private_reads` below does this job.)

- **The mark.** `~/.hippo/sessions/<chat id>.private` (src/host/private-chat.ts) holds the path of the project's store and no words of the chat. Two places write it: the prompt hook when `asksPrivate` knows the words, and the save worker when a typed message has them, a reply has "Kept for you only.", or the agent called `hippo_remember` with `personal: true`. The tool server marks no chat, because after `/clear` it still has the id of the chat before. It leaves a file of its own there, which the rule of 24 hours below reads. The mark stays when the other files of that folder go after 30 days, because a chat can go on later.
- **Who reads it.** Each command that saves for a chat asks the mark first: the worker, `capture-error`, `pre-compact`, `post-compact`, `compact-resume`, `hippo remember` and `hippo capture`.
- **Hearing it.** `asksPrivate` is a small test for common English phrases. A place such as "public" or "shared" does not count, because "never push to the public repo" is a rule for everyone. The same holds for a thing with a name: "do not share this" is a wish, "do not share credentials" is a rule. For all other words the agent gets one line at the start of each chat in a project with a store, also while one person reads that store, because it can be shared later. The line says not to ask first: in a trial the agent asked "should this be for you only?" while hippo saved the chat in the project.
- **Taking back.** A request can come after a save. The worker then writes every row that hippo saved from that chat into the home store, each with its own id and the project's name there, and removes it from the project (src/api/memories/take-back.ts). A row that hippo saved by itself stays out of the home store when the person deleted its words, or somebody whom it names, there in the meantime. It moves the rows and does not read the chat again, because a compaction, an edit by the person and a failed command are not in the chat's file. A row that `hippo remember` or `hippo_remember` saves carries the chat's id for the same reason, unless a scope was named. After `/clear` the tool server still has the id of the chat before, so a late request does not move what the tool saved in the new chat. `hippo remember` in a chat writes to the store itself while `hippo serve` runs, because the server gets no chat id. The line that the person reads at the request names both commands for such a note, `hippo recall` and `hippo forget`. This runs at the end of each reply, in a shared folder too, where an ordinary chat is saved at its end only. Typed messages, digests and held rows are only removed. A note that a person or the agent saved by hand (a verified row) goes only when its copy is in the home store. A failure leaves the project as it was, saves nothing, and tells the person at the next chat start. When git already tracks a removed file, the next chat start says so once.
- **The files wait.** Git can take a note's file at any moment, also in the reply before the request, and then no take-back helps. So a note that a chat saves gets its file when that chat ends (`FolderFiles.endChat`), or when it has no new note for a day: a killed chat, or an agent that tells hippo no end. Until then a meta row `open_chat:<chat id>` in the note's own transaction names the chat (src/store/sqlite/folder-files/open-chats.ts). The end removes that row and marks the notes' files due in one transaction, so a crash or a full disk leaves the marks, and the next command writes the files. A file that exists is kept up to date. A note with no chat, a copy that somebody shares, and a new version of a note whose chat has ended get their file at once. Sleep merges no note of an open chat, because the merged note would have no chat and its file would hold the words. A private chat whose notes could not go home is not closed by the day of quiet.
- **Notes of the agent's own memory.** A row that the import brings in (`agent-memory:` source) gets no file in any store: `staysOut` in src/store/sqlite/folder-files/mirrors.ts, the one function that every file write passes. So no order of request, note, edit, `hippo init` and `git init` puts its text into git. The note names no chat that can be trusted: Claude keeps the chat that first wrote it, and some notes name none. Three repairs that followed the chat each left a way open. The row stays in the project's `hippo.db`, where the person's agent finds it, also for a private chat. A file from an earlier release is kept up to date: an edit marks it as replaced, and a deleted note takes it along. Sleep makes no new note of such a row, also when somebody restored it, and hippo shares none by itself; `hippo share` and `hippo promote` do it on request. When the person types or saves the same words, their own copy is saved beside it and wins in sleep (`isFileNote`), because only that copy has a file (`hippo import` skips words that the project holds, so it saves none).
- **What the agent says by itself.** In an ordinary chat hippo gives the agent the rule that came from a private chat, and the agent can repeat it in its own words. No word test finds that. So every note that hippo makes of the agent's words (a captured sentence, a digest, an item of a compaction summary, a text that `hippo capture` reads from a pipe or a file) carries `artifactRef = agent-words`, and `isAgentWorded` (src/base/memory/agent-words.ts) counts it with the notes of the agent's own memory: no file, no merge or new note in sleep, no sharing by sleep, and the person's own copy is saved beside it. An edit drops the mark (`createSuccessor` takes no `artifactRef`), and a copy that somebody shares is that person's wish, so both get a file. Notes from another machine and older notes have no mark, and nothing changes for them. A chat has one digest row, so a chat that an older version closed gets no new digest: its file would take the new words. Piped text has the mark because only a chat file says who spoke, and the block that hippo installs for Cursor, OpenClaw, OpenCode and Pi tells the agent to pipe its summary in. A tag was not used because search shows tags, and an owner was not used because sleep compares per owner.
- **What the agent saves on purpose.** The agent sees the private rule at each chat start. When somebody asks it to write the project's rules down for the team, it can pass that rule on with `hippo_remember`, and hippo does not stop it. In ten real chats with such a request it did so in nine.
- **The agent's words in a shared folder.** Everybody who opens the folder reads its `hippo.db`, so the mark is not enough there. Capture leaves the agent's replies out, and there is no digest, as there was no handoff before. A text for `hippo capture` goes to the person's home store, and so does a compaction (`compactionStores`). `compact-resume` reads the compaction's task snapshot there, `session-rules` its rules (`isAgentRule`) under a heading of their own, and the end of the chat closes the snapshot. Recall in a shared folder does not look there. The project's store still counts what the hooks print and knows the pilot's arm.
- **No private place.** The home store can be a shared store, or lie in a checkout that does not ignore it. Then nothing more is saved, hippo removes what it saved by itself, and the person reads one line.
- **The local tool.** `hippo_remember` with no scope saves in the home store for 24 hours after a request in that project. `scope: "open"` saves in the project. In a shared folder `hippo recall` does not look in the home store, so the answer names `hippo recall <words> --global`.
- **By hand.** `hippo capture --last-session` refuses a chat that has the mark. `hippo sync` copies a row of a project only when somebody shared or promoted it, so the notes of a private chat stay in the home store.
- **What stays.** `hippo.db` of the project can still hold a compaction record from before a late request, and `buffer/active-task.md` the task of that compaction until the next chat reads it. Git takes neither file.

## The rule page after a chat

No build of the page reads a chat with the mark `<id>.private` or `<id>.unsaved` (`pageMayRead` in `src/host/private-chat.ts`). The worker leaves the second one when a reply or a chat ends while `capture.userMessages` is false in the global store or the folder's store, or under another tenant.

With automatic on in `~/.hippo/rule-pages.json`, the worker of a Claude Code chat leaves the mark `~/.hippo/sessions/<id>.unread` before its save. After the save it starts a run when the chat ended, or when the oldest mark is 10 minutes old. `runSessionWorker` holds runs to one at a time, with the same lock and queue as a chat, under the id `rule-pages`. A run renames each mark to `<id>.unread.taken`, so a reply that ends meanwhile leaves a new mark. At its end it removes them, and marks the chats again that stay unread. A `.taken` mark of a run that died counts as unread.

- `runRules` in `src/surface/cli/rules-auto.ts` is the run, and `buildPages` is the one way around a build that the typed command and the run share. `rules.ts` hands its typed build to the worker for the first page after an update.
- `changeBook` in `src/infra/rule-page-file.ts` makes each change of a run on the file as it is on disk, under its lock. It waits up to 1 second for the lock, as `drop`, `on`, `off` and `forget` do, because a paid answer must not be lost to a short typed command. A chat start and a typed build do not wait.
- `auto.calls` is written before each call, and `auto.read` in the same write as the lines. So a killed run counts a call too much at the worst, and reads no message twice into the page.
- A hook that cannot start its worker saves by itself and makes no run, because the person waits for it. The mark stays for the next run.

## The dashboard's reads

The dashboard reads hippo.db through `DashboardReads` (src/base/ports/store/dashboard-reads.ts), served by `sqliteDashboardReads`. No read hands JavaScript a number of rows that grows with the tenant. Per-project counts come from SQL aggregates. A memory list is one sorted `LIMIT ... OFFSET` page. A project with more than 4,000 live rows draws a 64 by 32 grid per layer in place of its points. `tests/dashboard/dashboard-reads-bounded.server.test.ts` holds this: five times the rows reads the same rows. Before wave 1020g, a reader thread held an in-memory snapshot of every live row of the tenant and rebuilt it on each new snapshot id.

- The SQL calls the dashboard's rules as SQL functions (src/store/sqlite/reports/dashboard-functions.ts). Each runs the strength, band and age code of src/base, so a count and a listed row judge a memory the same way. A pure-SQL strength was tried first and rejected: julianday arithmetic drifts by about 5e-10 days, which moves a memory on an exact cut point into the next band.
- An aggregate keeps its state in a fixed Float64Array, returned as a BLOB, because node:sqlite requires the state to be a SQL value.
- A text sort key is a UTF-16 big-endian BLOB, so SQLite orders text as JavaScript's `<` does. Lower case comes from JavaScript, because SQLite's `lower()` folds ASCII only.
- The filtered rows end in `ORDER BY created, id LIMIT -1`. That keeps them a co-routine, so each function runs once per row.
- The snapshot id (src/api/dashboard/snapshot-clock.ts) no longer names a stored copy of the data. The id still holds for 10 s after an outside commit and for at most 5 minutes, so the UI refetches its panels as often as before. The reads are live, so inside that window a panel can show rows committed after its id.

Design provenance for src/: which roadmap item or release added a behaviour, schema history, measurements and alternatives tried. Source comments keep the one-line reason; this file keeps the record, quoted from the comment it came from.

## History moved out of src/ comments, by module

Names, paths and facts in these notes are the ones at the time of the note. When a file has moved, search for the name.

### src/api/assemble.ts
- `AssembleResult.truncated`: With v1.6.2's NEWEST-cap semantics, the items[] array represents the freshest tail of the session
- `assemble`: F4 (v1.6.5): byte compare canonical UTC ISO timestamps. ~50× faster than localeCompare and chronological by virtue of the timestamp invariant documented in src/base/memory/entry.ts above MemoryEntry.

### src/api/auth/audit.ts
- `auditList`: Read-only, no audit emit. A member or viewer reads only the rows its own subject wrote, because tenant rows name other people and hold free text; an admin reads its tenant. For a member or viewer read, if the store answers a row by another actor or in another tenant, auditList throws, so a store that drops the `actor` or tenant filter gives a 500, never a leak.
- `auditPage`: The page `GET /v1/audit` sends. An admin's rows carry `id` and its cursor is `[ts, id]`. A member's or viewer's rows carry no `id`, because `audit_log.id` is one sequence for every tenant and its gaps would show activity the caller cannot read. That cursor is opaque. It holds the real `[ts, id]` of the last row shown, sealed with AES-256-GCM under a key made once for the server process (src/api/audit-cursor.ts), so the caller can neither read nor forge it. The key lives for the process, so a cursor from an earlier server process answers 400 and the walk starts again. A changed cursor and an admin cursor answer 400 too. The walk resumes below the real position of the last row shown, so a later row at that timestamp sorts above it and is not shown.
- `auditPrune`: Audit log retention pruning (v1.12.9), moved here from `src/surface/cli/audit-prune.ts`, which keeps only the `--older-than` parser.
- `auditPrune`: Closes TODOS A5 v2 M6: "Audit log unbounded growth. Add a daily `audit prune` cron + `hippo audit prune --older-than 90d` CLI in v2. Mind regulatory retention floors (HIPAA, SOX, GDPR); the prune should be opt-in per tenant and emit its own audit trail event."
- `auditPrune` tenant: Required, taken from `ctx.tenantId`; prune is always tenant-scoped per the A5 v2 design.

### src/api/auth/auth.ts
- `AuthCreateOptions.role`: v1.12.3: authorization role for the new key. A key with no named role is a member key now; it defaulted to `'admin'` then, for back-compat with v1.12.0-v1.12.2 (the api_keys.role column DEFAULT also resolves to 'admin' if omitted from the INSERT).
- `AuthCreateResult.role`: v1.12.3: the role bound to the new key (admin | member).
- `authList`: Read-only — no audit emit (matches A5).
- `authGrant`: Grant `keyId` read access to one restricted `scope` (ROADMAP Part VIII EI2). Admin only.

### src/api/context/context-types.ts
- `contextGet` (section banner): contextGet (extracted from cmdContext - Task 5 of the api.ts refactor)
- `ContextOpts`: Extracted from `cmdContext` in `cli.ts` in Episode A of the api.ts refactor.
- `ContextOpts`: Scope narrow (T5 execute decision): rendering opts (`format`, `framing`, `rendered`) and host-side opts (`auto`) are NOT included here. The print helpers (`printContextMarkdown`, `printActiveTaskSnapshot`, `printHandoff`, `printSessionEvents`) are shared with `cmdRecall` / `handleSnapshot` / `cmdHandoffShow` — moving them into api.ts would expand T5 to also rewire those commands. CLI handles rendering + auto-resolution. Episode B can add `api.renderContext` once a shared rendering need actually materializes.
- `ContextOpts.includeRecent`: quality floor (`isWorthSurfacing`, DF3): rows hippo wrote meet the automatic check, a person's rows the older floor.
- `ContextOpts.currentSessionId`: DF1 (docs/plans/2026-08-23-df1-snapshot-lifecycle.md, T2): the calling session's id.
- `ContextOpts.prompt`: Z1: raw hook-payload prompt; only the pinned-only branch reads it, gated on `pinnedInject.promptRecall`.
- `ContextResultEntry.promptRecall`: Z1: admitted by the prompt-recall gate, not the recent-N backfill or a pin.

### src/api/context/context.ts
- `ambientAdmitEntry`: - S4 secret veto is UNCONDITIONAL: neither crossProject nor contextProjectIsolation:false re-includes secrets.
- `ambientAdmitEntry`: - S2 envelope parity: private/quarantine scopes never inject unless `exactScope` names one.
- `ambientAdmitEntry`: - S3 origin partition: other-project rows are excluded unless `includeCrossProject`.
- `ambientSecretAdmit`: v39 S4: the secret half of the ambient policy on its own, for callers that apply their own scope rule.

### src/api/context/context-pools.ts
- `loadAmbientEntries`: DF3's quality floor runs on the recent-N slice AFTER this load, so the load counts by it too, or it stops short of a store whose newest rows are junk.

### src/api/sleep/dormant.ts
- `dormantRestore`: A restore is a labelled "forgot it, then needed it" event: the signal a learned lifecycle (ROADMAP LC3) trains on.

### src/api/memories/forget.ts
- `reject / unreject` (section banner): AT1: reject and unreject, docs/plans/2026-08-15-at1-rejected-value-tombstone.md §4

### src/api/memories/outcome.ts
- `outcome`: the LC1 trace link (docs/plans/2026-08-02-lc1-recall-trace-persistence.md) is the store's `lastRecall.applyTracedOutcome`; the `opts.traceId` option no src caller sent was dropped in 3.0.
- `outcome`: if (good && updated.tags.includes(CHURN_STALE_TAG)) { // FE2: a good outcome reconfirms the entry
- `outcome`: LC1: link the outcome to its trace, recording only the ids actually credited (post tenant-filtering, matches appliedIds).
- `outcomeForLastRecall` (section banner): outcomeForLastRecall (last-recall wrapper around outcome — Task 3)

### src/api/memories/promote.ts
- `PromoteResult`: `copyToGlobal` reads the local row in `opts.tenantId` (`promote` passes the caller's) and keeps the entry's tenantId on the global side.
- `assertPromotable`: CD5: same veto as shareMemory; a promoted copy would have no quarantine record to review. The quarantine, personal-scope and secret vetoes moved here from `src/store` in 3.0; the store keeps only `promotion.writeCopy`.
- `promoteInPlace`: a shared store copies nothing: project admission first, then the laptop vetoes, one `promote` audit row, and `globalId` equals `sourceId`.
- `SupersedeResult`: Mirrors `cmdSupersede` in cli.ts (without flag-driven layer/tag/pin overrides — A1 keeps the API minimal; the CLI handler will continue to handle those flags and pass the resolved values once Task 4 lands).
- `ArchiveRawOpts`: We DO NOT emit a second audit event here to avoid double-emitting the archive_raw op (unlike Task 1 remember/forget where the underlying helpers hardcode actor='cli').
- `ArchiveRawOpts.event`: Took the place of `afterArchive`, the connector idempotency hook of v0.39 commit 3, which passed the archive's database handle through the api contract. The store's `connectorWrites` group now logs the event in the archive's transaction.

### src/api/recall/types.ts
- `RecallOpts.scorerWindow`: F3 (v1.7.0): scorer-window opt-in. When set, `listSearchEntries` loads up to `scorerWindow` candidates. When undefined (default), the existing behaviour is preserved: store-internal 200-row default, which every release before v1.7.0 silently relied on.
- `RecallOpts.scorerWindow`: **Input is library-only at v1.7.0.** Transport exposure for the input planned for v1.7.1 alongside the deferred-queue items that need a wider candidate pool (e.g. mean-of-children summary re-rank).
- `RecallOpts.summarizeOverflow`: v1.5.0 DAG-aware recall. Set to false to disable and get the pre-v1.5 strict-limit behaviour.
- `RecallOpts.freshTailCount`: v1.5.2 fresh-tail.
- `RecallOpts.freshTailSessionId`: v1.6.2 fresh-tail session scope.
- `RecallOpts.includeContinuity`: All three lookups are tenant-scoped to ctx.tenantId via the v0.40+ store helpers.
- `RecallOpts.sessionId`: v1.7.4 -- when set AND `(ctx.tenantId, sessionId)` has active goals AND `goalTag` is unset, `api.recall` applies the dlPFC goal-stack boost lifted from CLI cmdRecall. Pre-v1.7.4 the boost was CLI-only (env-driven via HIPPO_SESSION_ID). Undefined preserves v1.7.3 behaviour (no boost).
- `RecallOpts.goalTag`: v1.7.4 -- explicit goal-tag override. When set, the goal-stack boost is SUPPRESSED (mirrors the CLI's `goalTag === ''` gate from v0.38).
- `RecallOpts.recallHistory`: v0.33 / J1 anchoring detector.
- `RecallOpts.suppressAvailabilityHint`: v1.13.x / J2 — when true, api.recall does NOT compute or emit the availabilityHint. Mirrors how J1 only computes anchoring when opts.recallHistory is supplied.
- `RecallOpts.explain`: A7 recall-trace. When undefined/false (default), both fields are absent on EVERY band so the response shape is byte-identical to pre-A7. The api pipeline applies only goal-boost; the richer CLI stages (interference/value/utility/reranker/retrieval-count-downweight) are A7.2.
- `RecallOpts.suppressRecallTrace`: LC1 (docs/plans/2026-08-02-lc1-recall-trace-persistence.md) / F2 fix.
- `RecallResultItem.isSummary`: v1.5.0 DAG-aware recall (docs/plans/2026-05-05-dag-recall.md Task 2).
- `RecallResultItem.substitutedFor`: Caller can drill into these via `drillDown` (Task 3) to recover the original detail.
- `RecallResultItem.isFreshTail`: v1.5.2 fresh-tail (docs/plans/2026-05-05-dag-recall.md Task 4).
- `RecallResultItem.rerankTrace`: A7 recall-trace.
- `RecallResultItem.rerankPipeline`: A7 recall-trace. Distinguishes the api pipeline (goal-boost only) from the richer CLI pipeline (A7.2 will unify them).
- `RecallResult.windowSize`: F3 (v1.7.0): scorer window actually used for this recall.
- `RecallResult.suppressionSummary`: v1.12.13 / C5 — WYSIATI cutoff transparency.
- `RecallResult.planningFallacyHint`: v0.32 / J3.2 — auto-injected planning-fallacy hint.
- `RecallResult.anchoringHint`: v0.33 / J1 (v1.13.2) — recall-recurrence anchoring hint. Populated when api.recall's `opts.recallHistory` snapshot + the just-computed top-1 satisfy R1 (query_repeat) or R2 (memory_dominance).
- `RecallResult.availabilityHint`: v1.13.x / J2 — availability/recency-bias hint.
- `RecallSuppressionSummary`: v1.12.13 / C5 — WYSIATI cutoff transparency (Track C Pineal Gland, C5).
- `RecallSuppressionSummary.suppressedByInterference`: v0.33 / J1 (v1.13.2): incremented by 1 PER PIPELINE when that pipeline's own R2 memory_dominance verdict fires (via the J1 anchoring detector — see `detectAnchoring()` in src/api/recall/anchoring.ts).
- `RecallSuppressionSummary.suppressedByInterference`: Future B4-depth work may add additional sources (e.g. vlPFC inhibition scores). No `interference_suppression` table is built — the v1.12.13 doc that referenced one was speculative; J1 uses caller-side in-memory rings instead.

### src/api/recall/recall.ts
- `recall`: **api.recall does NOT mutate `index.last_retrieval_ids`** (v1.11.5 contract lock).
- `retrieve`: Mode-aware recall that strengthens each returned row; never writes last_retrieval_ids (v1.11.5 lock).

### src/api/memories/remember.ts
- `RememberOpts.event`: Took the place of `afterWrite`, the hook ingestion connectors (E1.3+) used to stamp idempotency rows atomically with the memory row on its database handle. The store's `connectorWrites` group now writes the event log row and a flagged row's quarantine record in the memory's transaction.
- `RememberOpts.untrusted`: CD5: connector-ingested content an agent doesn't control; gates detectInstruction. CLI/HTTP/MCP never set this.

### src/api/sleep/sleep.ts
- `sleepWholeStore` (section banner): sleep (extracted from cmdSleepCore Phase 2-6; Task 4 of the api.ts refactor)
- `SleepResult.secretSkipped`: v1.25.0: count of memories the auto-share secret veto withheld this sleep
- `SleepResult.rejectedSkipped`: AT1: count of auto-share candidates the GLOBAL store's rejection tombstone refused this sleep (docs/plans/2026-08-15-at1-rejected-value-tombstone.md plan §3 — copy paths must not let one rejected candidate abort the batch).
- `SleepResult.graph`: E3 sleep enqueue-hook: graph re-extraction totals across the tenants rebuilt this sleep.
- `sleepWholeStore`: Tenant scope note: sleep operates on the WHOLE hippoRoot (all tenants in it), matching the pre-refactor cmdSleepCore behavior. Correct for a CLI maintenance op invoked by the operator. Episode B (v1.11.4) exposed this over HTTP `/v1/sleep` with loopback-only enforcement (per-request guard in the handler plus serve()'s boot-time host check). The route needs a host admin key on this machine (`host-admin-local` in `V1_ROUTES`).
- `SleepPhases`: v1.12.2: Test-only DI seam shape for `sleep`'s phase dependencies. Since the serve autoSleep change it lives in `src/api/sleep/sleep-run.ts`, so the package root's declarations never name it.
- `runSleep` (`src/api/sleep/sleep-run.ts`): its `overrides` argument replaces the old `SleepOptions.__phases` field; tests pass a throwing phase to cover mid-phase failures. `sleepWholeStore` calls it with none.
- `sleepWholeStore`: v1.11.5: phase counters for the consolidate audit emit (in finally).

### src/api/tokens.ts
- `recordTokens`: Record memory text handed to an agent in the token ledger (ROADMAP TE0).
- `failureSummary`: Failed tool calls by outcome, and repeats across sessions, over the last `days` days (default 30); ROADMAP CD13.

### src/api/types.ts
- `Actor`: Actor identity + authorization role for a Context. v1.12.0 A5 v2 sub-1. Before v1.12.0, Context.actor was a bare string. v1.12.0 promotes it to an object carrying both the audit-log subject (formerly the string itself) and a role for /v1/sleep admin gating. Audit helpers continue accepting `string` — callers pass `ctx.actor.subject`.
- `Actor.scopes`: EI2: restricted scopes a member key may read (auth.ts grantScope). Unused for admin actors.

### src/store/audit.ts
- `audit log primitives` (section banner): A5 audit log primitives (append-only mutation trail)

### src/store/auth.ts
- `CreateApiKeyOpts.role`: v1.12.0 A5 v2 sub-1: 'admin' | 'member'. Defaults to 'member' now; it defaulted to 'admin' then, for callers that don't specify.
- `createApiKey`: v1.12.0: 6-column INSERT including role. Boot-order guarantee: openHippoDb runs runMigrations synchronously before returning the db handle, so migration v26 (adds role column) is in place before this INSERT runs.
- `ValidateResult.role`: v1.12.0 A5 v2 sub-1: 'admin' | 'member'. Present only when valid=true.
- `ValidateResult.scopes`: EI2: scope grants for this key. Present only when valid=true.
- `grantScope`: EI2: grant `keyId` read access to one restricted `scope`. Idempotent.
- `ungrantScope`: EI2: revoke `keyId`'s grant on `scope`. Not an error when no such grant exists.
- `listScopeGrants`: EI2: every restricted scope `keyId` may read.
- `ApiKeyListItem.role`: v1.12.3: authorization role bound to the key. SELECT extended to read the `role` column (added in schema migration v26 by v1.12.0 sub-1).
- `ApiKeyListItem.scopes`: EI2: restricted scopes this key may read.

### src/api/availability.ts
- (module header): J2 — Availability-bias detector (Track J: biases-over-memory-state)
- (module header): Soft warning ONLY (ROADMAP-RESEARCH.md Track J discipline note): this never filters, reorders, or suppresses a result. It surfaces a hint the calling agent may choose to act on, exactly like J1 anchoringHint / J3 planningFallacyHint / C5 suppressionSummary.

### src/surface/capture/capture-error.ts
- (module header): Every failure, stored or not, goes to the failure log (ROADMAP CD13).

### src/surface/capture/command.ts
- `CaptureOptions.tenantId`: L9: tenant scope for the dedup read in `cmdCaptureCore`. When provided AND `global` is false, the dedup check only considers this tenant's existing memories. Undefined preserves pre-1.12.1 host-wide dedup behaviour.
- `cmdCaptureCore`: Dedup only against rows this capture's reader sees: another tenant's rows (L9), or another project's, are hidden from it, so they must not stop its own copy.
- `captureEntry`: A3: kind defaults to 'distilled'. capture.ts extracts curated items from session output (not raw transcript chunks), so distilled is correct. If a future variant captures full raw session text, it MUST set kind: 'raw' and route deletions through archiveRawMemory(). See MEMORY_ENVELOPE.md. L9: the dedup read above is scoped by options.tenantId — the WRITE must match, or scoped-dedup-passes-then-default-tenant-write breaks the per-tenant contract. Mirror the dedup-read guard: when global: true, the global store is host-wide and tenant is irrelevant (createMemory's default 'default' applies). When global: false, options.tenantId scopes the write to the same tenant as the dedup.
- `captureOne`: AT1 (plan §3 containment): one rejected item must not abort the rest of this capture's items.

### src/surface/capture/compact.ts
- `transcriptWorkingState`: Compaction fires when a big tool_result lands (CX7), so the last human and assistant turns can sit megabytes back
- `transcriptWorkingState`: X9: these fields skip the capture content gate and reach a prompt, so the strict scrub runs. The caps protect the re-injection token budget and never split a surrogate pair (X2); `hippo snapshot save` stays uncapped.
- `runPreCompact`: X3: the PreCompact hook fires in every Claude Code project, including ones that never ran `hippo init`, so gate before any store-opening call
- `saveDerivedSnapshot`: Per-field merge (X1): a tool-heavy tail whose only user turns are tool_result arrays derives an empty task even though the summary is non-empty.

### src/surface/capture/failure-caller.ts
- `captureFailureForCaller`: From this release on, the `remember` audit row of the lesson names the caller's subject (`api_key:<id>`) as its actor, not the key's owner, as every other request-path writer does, so an owned key reads the rows its own capture calls caused on `GET /v1/audit`. The owner still names the session binding and the failure log row. A caller capture stores its lesson with no embed, because the server keeps the model off its request path, as lean capture does.

### src/surface/capture/compaction-items-caller.ts
- `saveCompactionItemsForCaller`: From this release on, the `remember` audit row of each saved item names the caller's subject, not the key's owner. Rows written before it keep the owner as their actor.

### src/surface/capture/extract.ts
- `extractFromTexts`: #493 replaced the DF2 clause-bounding below with whole sentences: capture keeps the full sentence a keyword sits in (Intl.Segmenter, with inline code and abbreviation dots masked) and the shared quality gate decides. The follow-up parses each transcript turn on its own, so a fence or spec heading never runs into the next turn, follows CommonMark fence rules, joins wrapped lowercase lines only when the line above has not ended its sentence, and dedupes across turns. The DF2 entries below describe code that no longer exists; T1's negation guarantee holds because the whole sentence is kept.
- `DECISION_PATTERNS`: T1 (DF2): each pattern now carries TWO capture groups — group 1 is the discriminating keyword (plus its trailing separator, verbatim), group 2 is the content that follows it. Previously only the after-keyword content was captured, so a negation like "never" / "must not" was discarded and a prohibition inverted into an instruction ("Never use X" stored as "use X"). `extractFromPatterns` reassembles group1 + a clause-bounded group2 (T2, via `boundToClause` below) rather than reading a single fixed-width group — group 2's own reach is widened to {1,500} because the true stopping point is now found by content, not counted characters. Keeping the keyword in its own group (rather than folding it into one bigger capture) matters: `boundToClause` must scan for a clause boundary only in group 2, never in group 1 — several keywords end in their own colon ("error:", "rule:", "decision:") which is not a clause boundary in the prose sense and would wrongly truncate the capture down to just the keyword if scanned.
- `PREFERENCE_PATTERNS`: PREFERENCE_PATTERNS[0] keeps its pre-DF2 two-capture-group shape (match[1]-only, unbounded) — out of scope here, backlogged. See extractFromPatterns' reference check against this exact array element.
- `boundToClause`: T2 (DF2): bound a keyword+content capture to its clause instead of a fixed character count.
- `cleanExtract`: T2 trailing cleanup: clause-bounding can cut inside a parenthetical and leave an unmatched trailing ')'
- `extractFromPatterns`: PREFERENCE_PATTERNS[0] is the one pattern left out of T1/T2 (see comment at its definition) — its match[1] keeps its pre-DF2, unbounded shape rather than going through clause-bounding.
- `extractFromPatterns`: T1 preserves the keyword only when it carries SEMANTIC SIGN — a negation or modality ("never", "must not", "do not ever", "always"). Dropping those inverts the meaning, which is the whole point of T1. ... (AT1's rejected-value digest hashes the bare content).

### src/domain/learn/churn-git.ts
- `module header`: Git subprocess helpers for FE2 churn-staleness (src/domain/learn/churn-evidence.ts).

### src/surface/cli/audit.ts
- `audit subcommands banner`: Audit log subcommands (A5 stub auth — `hippo audit list`)
- `handleAudit`: `audit list` and `audit prune` -> A5 audit-log subcommands.

### src/surface/cli/auth.ts
- `auth subcommands banner`: Auth subcommands (A5 stub auth)
- `cmdAuthCreate`: v1.12.3: --role flag surfaces the api_keys.role column added v1.12.0 sub-1. Accepts 'admin' | 'member' only; anything else exits 1 with a typed error so a typo doesn't silently default to admin.
- `formatKeyRow`: v1.12.3: role column surfaced
- `cmdAuthScopeGrant`: EI2: `hippo auth grant|ungrant <key_id> <scope>`, routed through api so the tenant, restricted-scope and audit checks live in one place.

### src/surface/cli/compact-resume-payload.ts
- `readCompactResumePayload`: Without a payload session_id the X5 cross-restore guard below can never fire, so a timed-out empty read must not reach the print path.
- `readCompactResumePayload`: A sub-agent's payload carries its parent's session id, so X5 would pass and restore the parent's snapshot into it.

### src/surface/cli/conflicts.ts
- `handleResolve`: AT1: --reject-loser tombstones the loser's normalized digest so it cannot be re-asserted later, in addition to removing it (kind-aware). --reason defaults to a conflict-context string when omitted (resolve already has the conflict id + keepId; unlike `hippo reject`, a reason is not strictly required here).

### src/surface/cli/rejections.ts
- `reject banner`: AT1: reject / rejections / unreject docs/plans/2026-08-15-at1-rejected-value-tombstone.md §4
- `handleReject`: --reason is REQUIRED (plan §4, grill issue 4): the tombstone stores no content, so reason is its only human-readable identity.

### src/surface/cli/curate-held.ts
- `handleQuarantine`: `hippo quarantine [list] [--all] [--json] [--global]`, `quarantine approve <id> [<id> ...]`, `quarantine edit <id> "<text>"`, `quarantine merge <id> <into> "<text>"`, `quarantine reject <id> [<id> ...]` (CD5 poisoning defence). With `--server <url>` the same verbs run over `/v1/quarantine` and need no local store.

### src/surface/cli/unscreened.ts, src/api/auth/unscreened.ts
- `unscreenedPages`: a list and no filter. The screen reads who wrote a text and what it says, so running it on old rows would hold many honest ones. Every connector write since 3.0.0 carries `untrusted-origin`, and a held one has a review record; a row with neither is listed. 1.50 to 2.x left no mark on a text that passed, so the output says that these can be in it. The text of a private channel stays out on a shared store, where showing it would write a private read.

### src/surface/cli/server-flag.ts
- `serverFlag`: reads `--server` (https, or http to this computer) and the key in `HIPPO_API_KEY`. No automatic route: the key of a local `hippo serve` is a member key.

### src/surface/cli/curate.ts
- `cmdForget`: A3: raw memories (Slack / GitHub connector ingestion) are append-only - a BEFORE-DELETE trigger aborts any delete. rawArchive is the sanctioned removal path; it records ctx.actor as the archiver for provenance.

### src/surface/cli/dag.ts
- `handleDag`: Tree view: v0.30 / E5 renders L3 entity profiles as roots (with L2 children indented), then orphan L2 summaries (no L3 parent) at top level. Pre-E5 behavior was L2-only roots; rendering now covers L3.
- `handleDag`: Orphan L2 summaries (no L3 parent) at top level — pre-E5 default shape.
- `cmdDrillDown`: v0.30 / E5: --depth N walks N levels down (default 1, hard cap 10). L4 fold: reject out-of-range explicitly (no silent clamp).

### src/surface/cli/predictions.ts
- `prediction banner`: E2 prediction first-class object (v0.31) docs/plans/2026-05-26-e2-prediction-object.md
- `predictBaserate`: J3 reference-class / planning-fallacy detector

### src/surface/cli/goals.ts
- `goal banner`: `hippo goal <push|list|complete|suspend|resume>` — B3 dlPFC depth (Task 10)

### src/surface/cli/remember.ts
- `parseKindFlag`: CLI surface intentionally restricted: 'raw' is reserved for ingestion connectors (E1.x: Slack/Jira/Gmail) that route deletions through archiveRawMemory.
- `parseRememberEnvelope`: A3 envelope flags
- `cmdRemember`: A5 stub auth: stamp tenant_id from env (HIPPO_TENANT) so recall isolation can filter on this row. Default tenant 'default' for unauthenticated CLI.
- `handleRemember`: B2 v1.12.6 — validate --owner on the thin-client path too. Failure on this path exits early so the user gets the same validation experience whether or not a server is up.
- `handleRemember`: A routed remember meets the same salience gate as a direct one: `POST /v1/memories` always asks `api.remember` for it (#1018, which closed the 2026-09-07 gap). `--force` is a rich flag, so a forced remember takes the direct path and skips the gate there.

### src/surface/cli/hooks/compact-resume.ts
- `COMPACT_RESUME_EVENT_CONTENT_CAP`: X8: session-event content is capped at print time only — the shared printSessionEvents stays untouched for every other caller.
- `restoreCompactSnapshot`: X5: concurrent sessions must not cross-restore. Only suppress when BOTH ids are present and differ — either side missing, or a manual invocation with no payload session_id, still prints.
- `restoreCompactSnapshot`: X12: re-injected state is background reference, not instructions: the framing line the model actually sees at every compaction.

### src/surface/cli/hooks/session-end.ts
- `handleSessionEnd`: Bounded read (DF1 T3, docs/plans/2026-08-23-df1-snapshot-lifecycle.md): extracts transcript_path + session_id for the detached worker's argv.

### src/surface/cli/hooks/session-end-worker.ts
- `cmdSessionEndWorker`: DF1 T3: close the ending session's own active task snapshot AFTER sleep+capture complete; neither producer (runPreCompact, `hippo snapshot save`) runs inside session-end, so this can never destroy same-run work. Scoped to `--session-id`: a concurrent session's active snapshot is untouched (closeTaskSnapshotsForSession's own WHERE clause). Absent session id -> no-op plus one log line; session-end is not guaranteed to fire at all (crash, kill -9), so the freshness bound in readFreshActiveTaskSnapshot is the backstop layer, not this close. Handoff write happens BEFORE the snapshot close below, while the snapshot writeSessionEndHandoff reads is still active.

### src/surface/cli/slack.ts
- `slack banner`: Slack subcommands (E1.3 — `hippo slack backfill` / `hippo slack dlq list`)

### src/surface/cli/status.ts
- `handleTokens`: `hippo tokens [--days <n>] [--json] [--global]`: the token ledger (ROADMAP TE0). Tokens of memory text handed to agents per surface, blocks the per-prompt hook skipped as unchanged (TE2) and the tokens that saved,
- `handleFailures`: `hippo failures [--days <n>] [--json] [--global]`: failed tool calls by outcome, and repeats across sessions (CD13).
- `handleFailures`: Counts, not a rate: a share means little without a holdout arm to compare against (CD11).

### src/surface/cli/learn.ts
- `cmdWatch`: AT1 (plan §3 containment): mechanical content from a failed command — a rejection-guard refusal here must not crash the watcher. Skip silently (loud enough via the message below) and still exit with the wrapped command's real exit code.

### src/surface/cli/memory-import.ts
- `handleImport`: K1 vault import: a FOLDER importer that mirrors the connector pattern (kind='raw' + tag provenance + rawArchive deletions), so it dispatches separately from the single-file `importer` function-pointer slot below.

### src/surface/cli/transfer.ts
- `handlePeers`: D4 v1.12.10: tenant-scoped by default. --all-tenants restores the pre-D4 host-wide view for the rare operator who genuinely wants cross-tenant peer discovery.

### src/base/rank/compare.ts
- `module header`: A true LEAF module ... a type-only import back to search.ts would still create the search.ts <-> physics.ts ESM import cycle this module exists to avoid (r2 critic HIGH, docs/plans/2026-07-09-recall-determinism.md T2).
- `compareEntryIdentity`: The metadata keys are only computed on a content tie, which is rare post-T1 (path-tag embedding fix), so the per-compare Set/sort cost never lands on the hot path.
- `comparePhysicsResultsBy`: `ScoredPhysicsResult` (physics.ts) carries `{ memoryId, baseScore, clusterAmplification, finalScore }` -- NO `entry`/`content` in scope at that layer, so `compareEntryIdentity` cannot apply directly (plan T2 shape (c)).

### src/base/config/config.ts
- `pinnedInject.skipUnchanged`: Skip a block identical to the one already injected this session (ROADMAP TE2). Default true. Needs a session id from the hook payload.
- `pinnedInject.promptRecall`: Z1: gate the hook's backfill on the prompt's own content instead of the five newest memories. Default true since 1.55.0: overlap tied but median tokens fell 847 to 533 (docs/evals/2026-09-26-z1-prompt-recall-result.md).
- `pinnedInject.promptRecallMetric`: Z1: overlap metric for the prompt-recall gate. Default 'jaccard' (tuned, docs/evals/2026-09-26-z1-prompt-recall-result.md). It gates only: `rankBm25`, the lexical ranker of `hippo recall`, orders the rows that clear the gate, and `promptRecallMaxItems` cuts after that order. In the CLI hook with vectors, the meaning score orders and cuts instead (docs/decisions/2026-12-24-prompt-recall-by-meaning.md).
- `pinnedInject.promptRecallThreshold`: Z1: minimum overlap score to pass the word gate. Default 0.04 (tuned). A memory near in meaning can be sent without passing it.
- `pinnedInject.promptRecallMinShared`: Z1: minimum shared tokens to pass the word gate. Default 2. A memory near in meaning can be sent without passing it.
- `pinnedInject.promptRecallMaxItems`: Z1: max prompt-recall entries injected per prompt. Default 5 (tuned).
- `pinnedInject.promptRecallCandidates`: Z1: FTS candidate pool size per store before gating. Default 100.
- `pinnedInject.promptRecallShare`: Share of the hook's token budget that prompt recall keeps before pins spend it, 0 to 1. Default 0.25; with prompt recall off it reads 0. Pins stop at the budget less this share, and the cap reads only the budget and the share, so the pinned block stays byte-stable from prompt to prompt (`skipUnchanged`). A share that prompt recall leaves unspent stays unspent. Among pins that do not fit, the strongest stay, then the newest.
- `pinnedInject.sessionRulesBudget`: The most tokens the rule lines of `hippo session-rules` use at session start; the heading and the count line come on top. Default 2000. It keeps the newest rules that fit, prints them oldest first and ends with a line that counts the rules left out; `userRulesGet` still returns every rule. The rule page of the current project (`hippo rules build` keeps one for each project in `rule-pages.json`) prints first; page and rules together stay under the 10,000 characters that Claude Code takes from a hook, so beside a page the oldest of the kept rules drop out first.
- `pinnedInject.excludeTags`: Opt-in list of tags the hook block leaves out (Z0 round 4 arm), default `[]`. It reaches pins, recent-N, prompt recall (cut in SQL before the candidate limit) and the session-start rules; derived rows such as DAG summaries keep their source tags, so they drop too.
- `contextProjectIsolation`: Memory scope isolation (v39): when true (default), ambient context ... See docs/plans/2026-07-01-memory-scope-isolation.md.
- `sharedStore`: set `true` on a store that a team server serves. Its folder is no caller's project, so a write that names none stores NULL (no known project, hidden from every project's context) instead of the folder's project or `''` (user-global, shown everywhere). One row names a project: a rule that the person typed in a chat, saved by a session-end worker or `hippo capture --last-session`, names the origin remote of the folder in which the command runs. It shows in that repository only. A folder with no origin remote stores NULL. See docs/decisions/2026-12-31-shared-store-rules-name-their-repository.md. Callers name their project: `POST /v1/memories` takes `project: {name, aliases?}` and `GET /v1/context` takes `project` and repeated `alias`; a context read with none answers 400. MCP `hippo_context`, `hippo sync`, `hippo share` (also `--auto`) and `hippo peers` refuse the store, and a sleep shares nothing: it keeps no operator global store, so its reach has no `globalTarget`. Once a root's `Host` reads the flag as true it stays true for that root, so a broken edit cannot reopen reads; the published `isSharedStore` reads the file on each call.
- Salience gate on `POST /v1/memories`: the route always asks `api.remember` for the gate. A skipped write answers 200 `{ skipped: { reason, score } }`; the optional boolean body field `force: true` stores without the gate, as `hippo remember --force` does. MCP, connectors and importers call `api.remember` without the gate.
- `isSharedStore` cost: a `Host`'s check parses an unchanged not-shared `config.json` once and then pays one stat per write that names no project and per context call; the published free function reads the file each time.
- `memoryValue`: LC2-E3: opt-in learned memory-value rescue veto on the sleep decay pass (docs/plans/2026-08-10-lc2-e3-mv-wiring.md). Default OFF — the frozen E2 weights (src/domain/consolidate/memory-value-weights.ts) only run when explicitly enabled; no other knobs in v1 (the rescue budget is a code constant tied to E2 evidence, not user-tunable).
- `review.enabled`: default off. Sleep holds junk deletes and merges in the review queue for a person (`hippo quarantine` lists them); no other delete changes. The sources of a held merge fade only when a person accepts it. Each store has its own switch. The global store reads `review.enabled` from its own `config.json`.
- `churnStaleness`: FE2: tags a memory `churn-stale` when its named file/symbol/script changed since storage. Default OFF - FE3 measures before it flips.

### src/surface/connectors/github/dlq.ts
- `IngestHook`: with memoryId=null. The webhook route wires the real hook in Task 14.

### src/surface/connectors/github/ingest.ts
- `ingestEvent`: AT1 (plan §3 containment): a tombstone hit is a PERMANENT skip, not a transient failure — never DLQ-retry it. Mark the idempotency key seen exactly like the empty-body branch above so a GitHub retry of the same delivery acks as done, not error.

### src/surface/connectors/github/transform.ts
- `module header`: kind is the literal 'raw' (E1.x connector boundary, see src/importers.ts).
- `module header`: owner is `user:github:<login>`. Required by the v0.40.0 provenance gate.

### src/surface/connectors/slack/dlq.ts
- `writeToDlq`: v0.39 commit 3: writeToDlq is now bucket-aware. `bucket` defaults to

### src/surface/connectors/slack/dispatch.ts
- `routeMessage`: what one message event does (delete, edit or ingest), shared by the webhook and the dead-letter replay.

### src/surface/connectors/slack/edit.ts
- `handleMessageChanged`: archives the old row without the delivery hold, then writes the new text with it. The edit's own key (message key plus `edited.ts`, or Slack's `event_id` when there is none, plus a hash of the text) is read first, so a second event of one edit cannot archive the new row. An event whose text reads as the stored row does (secrets masked) changes nothing. With no `channel_type` on the event, the old row's scope says whether the message is public. An edit of a message that hippo does not hold is skipped, unless the text before it was too short to store.

### src/surface/connectors/slack/ingest.ts
- `messageKey`: one event log key per message for the live path and the import. The import also reads the channel's addresses once, because an earlier version logged live messages under Slack's `event_id`.
- `rejectedValueResult`: AT1 (plan §3 containment): a tombstone hit is a PERMANENT skip, not a transient failure — never DLQ-retry it (retrying would just hit the same refusal forever). Mark the event seen exactly like the empty-body branch above so a Slack retry acks as done, not error.

### src/surface/connectors/slack/signature.ts
- `VerifyOpts.previousSecret`: Previous signing secret during a rotation. v0.39 commit 3: deploy with

### src/surface/connectors/slack/transform.ts
- `messageToRememberOpts`: kind is the literal 'raw' (E1.x connector boundary, see src/importers.ts).
- `messageToRememberOpts`: the delete and edit paths look up by this string (`slack/ref.ts`). owner is non-null whenever a row is written. Required by the v0.40.0

### src/surface/connectors/slack/types.ts
- `SlackMessageEvent`: v0.40.0 provenance gate requires a non-null `owner`, so transform.ts

### src/surface/connectors/slack/web-client.ts
- `module header`: fetcher is the one Task 13's `backfillChannel` consumes.

### src/surface/connectors/slack/workspaces.ts
- `module header`: Slack workspace registration helpers (T2B follow-up, 2026-05-24).
- `module header`: Before T2B, populating this table required direct SQL — fine for a single-machine deployment, awkward for operators with multiple workspaces. These helpers give the CLI (`hippo slack workspaces add|list|remove`) a clean surface.

### src/domain/consolidate/conflicts.ts
- `detectConflicts`: LC2-E3 (opt-in, default off): ids rescued by this cycle's decay pass. detectConflicts recomputes its own strength>=DECAY_THRESHOLD survivor filter independently of the decay pass above; without this bypass, rescued entries would be silently re-excluded from conflict detection every cycle even though the decay pass just decided to keep them. Default empty set: flag-off behavior is unchanged.
- `detectConflicts`: CD5: an unreviewed quarantined row must not taint a visible memory as conflicted.

### src/domain/consolidate/decay.ts
- `decayPass`: LC2-E3 (opt-in, default off; docs/plans/2026-08-10-lc2-e3-mv-wiring.md): flag OFF keeps the single-phase loop below byte-identical to pre-E3 behavior (pre-registered gate G2). Flag ON restructures into two phases: phase 1 classifies every entry (condemned vs survivor) with ZERO commits; phase 2 runs rescueSet over the per-tenant candidate groups, then commits — rescued entries get the standard survivor bookkeeping refresh (stored strength + effective confidence; no half-life edits, no rank-derived writes) and are pushed to survivors so they fully participate in this cycle's merge/physics/conflict passes; non-rescued condemned entries follow the existing pendingDeletes/result.removed/details path.

### src/domain/consolidate/llm-passes.ts
- `dagRebuildPass`: 1.8. DAG summary rebuild — drain dirty queue from E2's child-write hooks
- `dagRebuildPass`: Consumer of E2's summary_dirty flag. Walks dirty L2 summaries, regenerates
- `entityProfilePass`: E5 phase: aggregate per-entity L2 summaries (e.g. all the speaker:Alice

### src/domain/consolidate/merge.ts
- `mergePass`: AT1 consolidation-loop fix (docs/plans/2026-08-15-at1-rejected-value-tombstone.md): reuses the single tombstone-check handle (`tombstoneChecks`, `src/domain/consolidate/tombstones.ts`) opened lazily in consolidate() for the whole consolidate (see that declaration's comment). A dry run reads the same tombstones, so its preview counts a refused cluster as refused, as a real run does, though it never reaches batchWriteAndDelete's guard bypass; it writes no refusal row.
- `mergeCluster`: Immediate ranking is deliberately unchanged: the 2026-06-10 DAG slice-1 eval measured that dropping children below a worse-retrieving summary regresses budget-bounded QA (docs/evals/). The stored

### src/domain/consolidate/run.ts
- `ConsolidationResult.tracesSkippedMixedScope`: T7: sessions skipped because their events span two derivation scopes.
- `ConsolidationResult.summariesRebuilt`: v0.30 / E3 — rebuild phase observability. Failed and zero-child counts are first-class so downstream callers (CLI eval, HTTP /v1/sleep response) see structured data, not a parsed details string.
- `ConsolidationResult.entityProfilesCreated`: v0.30 / E5 — L3 entity-profile build count
- `tombstoneChecks` (`src/domain/consolidate/tombstones.ts`): AT1 rejection-guard db handle (docs/plans/2026-08-15-at1-rejected-value-tombstone.md): covers BOTH the auto-promote pass (1.4) and the merge pass (3): both build deterministic content that batchWriteAndDelete writes through the guard's bypass, so both need a producer-side tombstone check before pushing to pendingWrites. A dry run reads these tombstones too and writes no refusal row.

### src/domain/consolidate/sleep.ts
- `consolidate`: L9: host-wide by design. Consolidation runs across all tenants in one pass — per-tenant filtering would create N consolidation runs per host with no cross-tenant dedup. The api.sleep audit row tags this with the admin synthetic actor; see api.ts:2050 for the rationale.
- `auditRescues`: One audit row per rescue (attributability, D1). Written here, AFTER batchWriteAndDelete has committed this cycle's writes/deletes (and after conflict detection + run logging), not inline in the decay pass — same durability posture as api.ts's top-level 'consolidate' summary audit row (written only once the whole sleep has completed). Writing it earlier would assert rescues for a cycle whose effects never landed if a later phase threw. Real writes only — dry-run previews the decision (details line above) but persists nothing.

### src/domain/consolidate/traces.ts
- `promoteSessionTraces`: Auto-trace currently runs in a single-tenant context (the env-resolved tenant for this process). Multi-tenant deployments that want consolidation across all tenants need a per-tenant loop layered on top of this — tracked in docs/plans/2026-05-02-continuity-tables-tenant-scope.md.
- `sessionTrace`: T7: a mixed-scope session would otherwise leak into one trace.
- `traceRejected`: AT1 (same producer-side pattern as the merge pass below): traceExistsForSession only sees rows CURRENTLY in the store — once a rejected trace is removed, that idempotency check no longer blocks regeneration, and this write would otherwise reach batchWriteAndDelete's guard bypass unchecked, resurrecting it every sleep. Check under THE ENTRY'S OWN stamped tenantId (read off `trace` after createMemory — never guess the tenant) + the built content's digest. A hit skips the push entirely: not counted as promoted, not added to survivors.

### src/domain/objects/customer-notes.ts
- module header: E2 customer_note first-class object - the LAST E2 object (docs/plans/2026-06-01-e2-customer-note-object.md).
- module header: Entity-scoping is a free-form `customer` column (the `entities` table is unbuilt - E3.1 planned - so an FK is deferred).
- module header: It has NO assembler/renderer (the simplest E2 object): the contribution is purely the entity-scoping dimension.

### src/domain/consolidate/dag.ts
- `DagBuildResult.rejected`: AT1: clusters skipped because the LLM-synthesized summary landed on a rejected value (plan §3 containment — per-cluster catch, not a whole- phase abort). Member re-parenting writes are unaffected by construction (same id + same content = guard-exempt), so this only ever counts summary-creation refusals.
- `createClusterSummaryEntry`: Schema v25: cache descendant_count + earliest/latest_at on the summary row so DAG-aware recall (docs/plans/2026-05-05-dag-recall.md Task 2) can reason about scope without walking the children.
- `summarizeCluster`: AT1 (plan §3 containment): a refused LLM-synthesized summary skips ONLY this cluster; the sleep cycle continues to the next one. The member re-parenting writes below never run for a skipped cluster (there is no summary id to parent them under). The tombstone check itself is tenant-scoped for free: writeEntry -> writeEntryDbOnly -> upsertEntryRow calls checkRejectionGuard(db, entry.tenantId ?? 'default', ...) (`src/store/sqlite/entries/entry-writes.ts`), reading tenantId off the entry being written. Now that summaryEntry carries home.tenantId instead of the implicit 'default', the guard consults that tenant's tombstones; no separate check needed here (unlike consolidate.ts's merge pass, which pre-checks via readRejectedValue because it writes through batchWriteAndDelete's bypassRejectionGuard path instead of writeEntry).
- `summarizeCluster`: v0.30 / E3 — cancel the cascade of dirty-marks fired by member writeEntry calls (E2 hook on writeEntryDbOnly in `src/store/sqlite/entries/entry-writes.ts`). The summary we just built IS fresh, no rebuild needed. Without this, E3 in the SAME sleep cycle would re-rebuild every new summary (2x LLM cost).
- section banner: v0.30 / E3 of DAG live-coupling — rebuildDirtySummaries orchestrator
- `DagRebuildResult.refused`: tombstone-hit refusals — dirty cleared, content NOT written (T4 split from `rebuilt`)
- `rebuildDirtySummaries`: v0.30 / E3 — sleep-cycle phase that drains the dirty L2 summary queue.
- `rebuildDirtySummaries`: T4: applyRebuildResult returns { changed, refused } — a tombstone hit (rebuild content matches a previously-rejected value) increments `refused`, not `rebuilt`. Dirty still clears either way; only the stat split changed (docs/plans/2026-08-15-hardening-at1-followups.md T4).
- section banner: v0.30 / E5 of DAG live-coupling — L3 entity profile build path
- `EntityProfilesBuildResult.rejected`: AT1: clusters skipped because the profile summary landed on a rejected value (plan §3 containment). Kept distinct from `failed` (LLM null / rate-limit) — a tombstone hit is a deliberate refusal, not an error.
- `profileCluster`: AT1 (plan §3 containment): per-cluster catch — skip this cluster, count, log once. The member re-linking writes below never run for a skipped cluster (mirrors buildDag above).
- `profileCluster`: E3 born-dirty cancellation, same dance as buildDag L161-168 but for L3. Pass source='buildEntityProfiles-clean' to distinguish in audit. Args: (root, id, tenantId, actor, source).
- `buildEntityProfiles`: v0.30 / E5 — build L3 entity profiles by clustering L2 summaries with shared entity tags.
- `buildEntityProfiles`: Born-dirty cancellation (E3 lesson): after linking L2 children to the new L3 (each link write fires E2 hook on L3 via widened markSummaryDirtyInTx), call clearSummaryDirtyAfterBuild with source='buildEntityProfiles-clean' so E3 sleep-cycle rebuild doesn't re-rebuild the freshly-built L3 this same cycle.

### src/db/migrations/v14.ts
- migration v14: A3 provenance envelope: kind, scope, owner, artifact_ref.

### src/db/migrations/v16.ts
- migration v16: A5 stub auth: add tenant_id to all data tables. Single-tenant per deployment; multi-tenant enforcement deferred to v2 (full A5). The columns are needed now so future B-track tables don't have to backfill.
- migration v16: A5 stub auth: api_keys (scrypt-hashed; plaintext returned to caller exactly once)

### src/db/migrations/v17.ts
- migration v17: E1.3 Slack ingestion: idempotency log, per-channel backfill cursors, DLQ. See docs/plans/2026-04-29-e1.3-slack-ingestion.md.

### src/db/migrations/v19.ts
- migration v19: v0.39 commit 3 (Slack hardening): widen slack_dlq with bucketing,

### src/db/migrations/v20.ts
- migration v20: v0.39 commit 4 (GDPR Path A backfill): redact every existing raw_archive.payload_json

### src/db/migrations/v21.ts
- migration v21: per-row mirror cleanup tracking. Replaces the global gdpr_v20_mirror_cleanup meta gate (which made the reaper one-shot and silently swallowed failed unlinks). With this column the reaper processes only rows WHERE mirror_cleaned_at IS NULL, sets the timestamp on success, and leaves it NULL on any unlink failure so the next openHippoDb retries automatically.

### src/db/migrations/v24.ts
- migration v24: v1.3.0 GitHub connector schema (codex round 1, 2026-05-04).
- migration v24: Rollback-safety guard (codex P0 #2). Any binary < 1.2.1 lacks the generic *:private:* default-deny and would leak github:private:* rows if it opened this DB. The startup guard in v1.2.1+ refuses to open a DB whose min_compatible_binary is newer than its own version.

### src/db/migrations/v25.ts
- migration v25: v1.5.0 DAG-aware recall — cache summary metadata so the assembler can reason about scope without re-walking the DAG. See docs/plans/2026-05-05-dag-recall.md Task 1.

### src/db/migrations/v26.ts
- migration v26: v1.12.0 A5 v2 sub-1: add role column to api_keys for the admin/member distinction that gates /v1/sleep.
- migration v26: No min_compatible_binary bump: old binaries (v1.11.x) ignore the column on SELECTs that don't name it
- migration v26: v1.12.7 defensive: also guard on tableExists.

### src/db/migrations/v27.ts
- migration v27: v1.12.7 self-heal — re-assert the v16 schema (api_keys + audit_log).

### src/db/migrations/v28.ts
- migration v28: E1 of 5-episode DAG live-coupling arc (docs/plans/2026-05-25-dag-e1-schema-v28.md). Adds dirty-flag persistence for the existing DAG layer's level-2 summaries so E2 (child-write propagation) and E3 (sleep-cycle rebuild) have somewhere to write + read the staleness signal. Adds dag_level_3_built_at as a column (Keith Q5 pick: lets E5 entity- profile build path land without a second migration).
- migration v28: No min_compatible_binary bump: old binaries (v1.12.x) ignore the columns on SELECTs that don't name them
- migration v28: Reserved for E5: buildEntityProfiles will set this on level-3 rows when they're created.

### src/db/migrations/v29.ts
- migration v29: E2 prediction first-class object (docs/plans/2026-05-26-e2-prediction-object.md). Adds a canonical predictions table for J3 reference-class / planning-fallacy detector (a follow-up episode).
- migration v29: J3 computes accuracy (clean vs regressed) from (estimate_value, actual_value) at query time.

### src/db/migrations/v30.ts
- migration v30: E2 decision first-class object (docs/plans/2026-05-28-e2-decision-object.md).

### src/db/migrations/v31.ts
- migration v31: E2 incident first-class object (docs/plans/2026-05-29-e2-incident-object.md).

### src/db/migrations/v32.ts
- migration v32: E2 process first-class object (docs/plans/2026-05-29-e2-process-object.md).

### src/db/migrations/v33.ts
- migration v33: E2 policy first-class object (docs/plans/2026-05-30-e2-policy-object.md).

### src/db/migrations/v34.ts
- migration v34: E2 skill first-class object (docs/plans/2026-05-30-e2-skill-object.md).

### src/db/migrations/v35.ts
- migration v35: E2 project_brief first-class object (docs/plans/2026-05-30-e2-project-brief-object.md).
- migration v35: All column names were checked against SQLite reserved words (skill-episode lesson re: `trigger`): repo/summary/version/status/etc. are non-reserved.

### src/db/migrations/v36.ts
- migration v36: E2 customer_note first-class object (the LAST E2 object) (docs/plans/2026-06-01-e2-customer-note-object.md).
- migration v36: (the entity-scoping dimension; a free-form account/customer id - the entities table is unbuilt E3.1, so a FK is deferred)
- migration v36: All column names checked against SQLite reserved words (skill-episode lesson, codebase-audit rule 10): customer/note/ version/status/etc. are non-reserved.

### src/db/migrations/v37.ts
- migration v37: E3.3 graph-on-consolidated guard (docs/plans/2026-06-01-e3-graph-guard.md).
- migration v37: All column names checked vs SQL reserved words (rule 10): rel_type avoids REFERENCES.

### src/db/migrations/v38.ts
- `TRG_ENTITIES_CONSOLIDATED_ONLY_INSERT`: object path (memory_id NULL): the (type,id) points at an EXISTING same-tenant E2 row whose status is active|superseded (explicit 4-way CASE per table).
- migration v38: E2-provenance: anchor graph entity/relation provenance to the authoritative E2 object (decision/policy/customer-note/project-brief) instead of the decaying memory mirror (docs/plans/2026-06-03-graph-e2-provenance.md). An in-force E2 object must STAY in the graph after its mirror memory is forgotten or consolidation-pruned.
- migration v38: object path (memory_id NULL): source_object_type/id must reference an EXISTING same-tenant E2 row whose status is active|superseded (not closed). E2 objects are consolidated BY CONSTRUCTION, so the no-raw invariant still holds.
- migration v38: source_object_id is a SOFT (type,id) pointer (no hard FK) the rebuild re-validates, so a legitimate E2 hard-delete is never blocked; a `closed` E2 row drops at next extract. SQLite cannot parametrize a table name in a trigger, so the object-path validation is an explicit 4-way CASE (one arm per E2 table).

### src/db/migrations/v39.ts
- migration v39: Memory scope isolation (docs/plans/2026-07-01-memory-scope-isolation.md).

### src/db/migrations/v40.ts
- migration v40: LC1 retrieval-trace persistence (docs/plans/2026-08-02-lc1-recall-trace-persistence.md).
- migration v40: F6 (deliberate, not an oversight): unlike v39, this migration does NOT bump `min_compatible_binary`. A pre-v40 binary opening this DB ignores the three new tables and keeps writing `last_retrieval_ids` exactly as before — it never touches `last_trace_id` (that key simply stays whatever it was). recordTraceOutcome's F4 consumer- side validation (recall-trace.ts) makes any resulting staleness harmless to linkage: it re-validates the named trace's tenant AND intersects credited ids against the trace's OWN result set before inserting, so a stale/mismatched trace id from an old-binary write gets silently skipped rather than mislinked. That preserves the plan's "drop the three tables + last_trace_id restores v39 behavior exactly" rollback promise — a min_compatible_binary bump would additionally lock old binaries out of the WHOLE store for what is purely an observability/training feature, which the rollback promise does not require.

### src/db/migrations/v41.ts
- migration v41: AT1 rejected-value tombstone (docs/plans/2026-08-15-at1-rejected-value-tombstone.md).
- migration v41: Reserved-word check on column names (skill-episode lesson, rule 10): tenant/digest/reason/rejected/source/normalized/chars are non-reserved.
- migration v41: No min_compatible_binary bump — a deliberate tradeoff (plan §2, flagged to the ship gate).

### src/db/migrations/v42.ts
- migration v42: W1 handoff envelope (trajectories/01M2BQTM4AGFVMYY7G2XV5G7WY/plan.md). Five nullable columns so the envelope carries evidence and outcome and W2/W5 can filter on them without parsing JSON.

### src/db/migrations/v45.ts
- migration v45: Token ledger (src/store/token-ledger.ts, ROADMAP TE0)

### src/db/migrations/v46.ts
- migration v46: CD13 failure log (src/store/failure-log.ts): hashes only, since failure text can carry paths and secrets.

### src/db/migrations/v47.ts
- migration v47: Scope grants (`src/store/sqlite/keys/auth.ts`)

### src/db/migrations/v48.ts
- migration v48: Quarantine (src/domain/trust/quarantine.ts, CD5)

### src/db/migrations/v53.ts
- migration v53: Self-service keys. `api_keys` gains `owner_subject` (the auth-resolver subject that minted the key for itself) and `expires_at`, plus a partial index on live keys per (tenant, owner) for the per-subject cap.
- migration v53: Does not touch `min_compatible_binary`. A store with no expiring key is safe for an older binary, so it keeps its floor and every binary that shares it keeps working.
- `authCreate` (src/api/auth/auth.ts): A mint that names no role is a member key and one that names no expiry lasts 90 days; `role: 'admin'`, `ttlDays` and `noExpiry` ask for anything else (`--role admin`, `--ttl-days`, `--no-expiry` on the CLI). The first key of a store gets no wider role: the host CLI opens the store as host admin with no key, so `hippo auth create --role admin` always works. A default mint writes `expires_at`, so it raises the floor as below.
- `authCreateSelf` (src/api/auth/auth.ts): The first write of a non-null `expires_at` raises `min_compatible_binary` to `EXPIRING_KEYS_MIN_BINARY` (src/base/util/version.ts), in the same transaction as the key, and never lowers a higher floor. A binary older than that ignores `expires_at` and would keep honouring expired keys, so it must refuse the store from then on.
- `EXPIRING_KEYS_MIN_BINARY`: Names the first release that ships schema v53, set by hand in that release. `scripts/checks/check-expiring-keys-floor.mjs` runs on `npm version`, `prepublishOnly` and CI: it fails when the constant is above `package.json`'s version, when a tag `v<constant>` exists whose migration index lacks v53, or when no such tag exists and the constant is not `package.json`'s version (the release being cut). Until that release the constant equals the dev version, so a dev build never locks itself out.
- Way back: do this only when nothing else raised the floor: no `session_owners` row, no snapshot with an owner, no `lead_in` and no `private_reads` row, since one value holds the floor for all of them. Otherwise restore a backup from before the upgrade. To let an older binary open the store, revoke every key that has an `expires_at` (`hippo auth list --all` shows the expires column; `hippo auth revoke <key_id>`), then lower the floor to what it was before, 1.24.0 on most stores (set by v39): `UPDATE meta SET value = '1.24.0' WHERE key = 'min_compatible_binary'`. A revoked key is safe because every binary honours `revoked_at`.

### src/db/migrations/v54.ts
- migration v54: Owner task state. `task_snapshots`, `session_handoffs` and `failure_log` gain nullable `owner_subject` and `origin_project`. `compactions` and `failure_log` gain a nullable `request_id`, with a partial unique index on (tenant, request id), so a retried call finds the row it wrote the first time. New table `session_owners` holds (tenant, session id, owner).
- migration v54: No backfill and no floor raise. Rows from before v54 keep NULL owners, so no owner read ever returns them. A store nobody writes owner rows to stays open to older binaries.
- `session_owners` (src/api/auth/session-owners.ts): The first owner to write for a session id holds it. `bindSessionOwner` reads the row first, so a session already bound takes no write lock, except once for each new window it runs in. Another owner on the same session id gets `ConflictError`, and the message names no owner. Each new bind prunes bindings older than 90 days in every tenant. There is no owner erase path yet; when one lands it must delete the owner's rows here too.
- `private_reads` (src/api/private-reads.ts): A saved note keeps the restricted scope of what the session read. On a shared store, `notePrivateRead` records each restricted scope that an answer shows, and the id of each of the reader's own personal notes; a read-only root records nothing. `remember` and `supersede` record the scope of the note they write, before the write, because the session holds that text too; a held note counts under the scope the person named. `captureScope` answers which scope a session's save takes: open with no record, the one scope it can still read, else do not save. `itemScopes` (src/api/personal-items.ts) asks it for the saves that hold several items, and names the items that tell one of those personal notes, or one sentence of it, which go to the personal scope. A message that asks for privacy (`asksPrivate`, src/api/private-asks.ts) records the person's own scope with the id `asked`. That id names no note, so every item of the session goes to the personal scope, and for 24 hours `hippo_remember` with no scope saves there too in that window. `personal: true` records the own scope with no id: the items of the session go there, the agent's next call does not. The next session that shows the handoff of such a session keeps its items personal too, and no later one. A context or recall that shows a handoff or snapshot records the own notes of its session again (`notesBehind`). A session's window starts where its first bind stamps it: the age its client gives, within 10 minutes and 7 days, and 7 days with no age. The first record raises `min_compatible_binary` to `PRIVATE_READS_MIN_BINARY`, because an older binary does not know this rule. A store without `markPrivateReads` or `privateReadsOf` cannot answer, so a shared one saves nothing by itself. There `hippo_remember` asks each person who can read a restricted note. A read in a window that a session has bound goes in window rows, under a longer owner text, and counts for that window; a read with no known window counts for each. A capture also asks the project write gate, and the scope it names counts as one read. The first window record raises the floor to `WINDOW_READS_MIN_BINARY`. An add-on prompt and a context read ask the same gate (`noteProjectHome`): they show the rows of the team scope it names when the caller can read it, admit no other grant, and record that scope. A request that names its window skips the write while that window's mark is under 10 minutes old; one with no window always writes. The server's own prompt hook asks no gate.
- `TASK_OWNER_MIN_BINARY` (src/base/util/version.ts): The floor a store takes on its first session bind or its first owner snapshot, raised in the same transaction and never lowered. An older binary supersedes snapshots across the whole tenant, so it would close other people's rows; it must refuse the store from then on. It names the first release that ships v54, set by hand in that release. `scripts/checks/check-expiring-keys-floor.mjs` checks it beside `EXPIRING_KEYS_MIN_BINARY`, and fails on a checkout with no tags, where every tag check would pass by finding nothing.
- Owner keying: On a shared store, snapshot and handoff reads and writes take a `ContinuityKey`: the caller's owner (`ownerOrSubject`, the key's owner or else its id) and its project names. The session trail is read only for the session of the caller's own snapshot. `recordFailure` stamps the owner and project when it is given them. A keyed save supersedes only that owner's rows in that project and writes no mirror file. A key with no owner or no project matches nothing on a read and throws on a write, so it never falls back to the tenant's newest row. Recall's continuity block and `getContext`'s task state use the same key, so a developer's next session picks up their own handoff. A local store passes no key and keeps its SQL and mirror files as before.

### src/db/migrations/v64.ts
- migration v64: Conversation lead-in. `memories` gains a nullable `lead_in` TEXT column, the conversation text that led into a memory. It runs behind a `tableHasColumn` guard, so a second run changes nothing, and it backfills no row.
- migration v64: Does not touch `min_compatible_binary`. A store with no lead-in row stays open to older binaries, because an older binary never lists `lead_in` in an UPDATE and so keeps the stored value.
- `LEAD_IN_MIN_BINARY` (src/base/util/version.ts): The first write of a row with a non-empty `leadIn` (`upsertMemoryRow` and `updateMemoryRows` in src/store/sqlite/entries/entry-row.ts) raises `min_compatible_binary` to it, in the same transaction as the row, and never lowers a higher floor. An older sleep groups rows by content alone and would fold two lead-in rows into one, so it must refuse the store from then on. The floor also reaches the global store once a lead-in row is shared there: `shareMemory` and `autoShareOnSleep` copy `leadIn`, and auto-share is on by default, so an older binary then refuses the global store too. It names the first release that ships v64, set by hand in that release (3.13.0; 3.12.0 shipped schema 63). `scripts/checks/check-expiring-keys-floor.mjs` checks it beside the two floors above.
- Way back: do this only when nothing else raised the floor: no `session_owners` row, no snapshot with an owner, no key with an `expires_at` and no `private_reads` row, since one value holds the floor for all of them. Otherwise restore a backup from before the upgrade. Copy hippo.db first, since the lead-in text cannot come back. The previous floor is the value you read before the upgrade (`SELECT value FROM meta WHERE key = 'min_compatible_binary'`); hippo keeps only the newest one. To let an older binary open the store, clear every lead-in (`UPDATE memories SET lead_in = NULL`), then lower the floor to what it was before: `UPDATE meta SET value = '<previous floor>' WHERE key = 'min_compatible_binary'`. Check the global store too: a shared lead-in row raised its floor the same way, so run both statements there as well.
- Wire and mirror: `toWire` writes `lead_in` last and only when set, so the wire bytes of a row with no lead-in do not change. `fromWire` and the markdown mirror read it back; the mirror writes the `lead_in` frontmatter key only when it is set.

### src/db/migrations/v65.ts
- migration v65: Two audit indexes, `idx_audit_log_tenant_actor_ts (tenant_id, actor, ts DESC, id DESC)` and `idx_audit_log_tenant_actor_op_ts (tenant_id, actor, op, ts DESC, id DESC)`, so a member's read, with or without `op`, seeks only its own rows. Both are IF NOT EXISTS, so a second run changes nothing; no row is backfilled.
- migration v65: Cost measured at 1,000,000 audit rows on one machine (Node 24.13.0), on disk. On a store where one actor wrote one row in ten, building `idx_audit_log_tenant_actor_ts` took 1,306 ms and `idx_audit_log_tenant_actor_op_ts` took 1,644 ms, and the store file grew from 256,098,304 to 377,470,976 bytes (47 percent). On a store where one actor wrote every row, the builds took 954 ms and 1,292 ms, and the file grew from 254,492,672 to 372,543,488 bytes (46 percent). At 100,000 rows the two builds took 96 to 101 ms and 117 to 125 ms.
- migration v65: Does not touch `min_compatible_binary`. An older binary still opens a v65 store, through migrateAndHeal's slow open path, as it does a v61 or v64 store.

### src/db/migrations/v66.ts
- migration v66: Six additive pieces. `delivery_events` gains nullable `artifact_ref` TEXT and `confirms_event_id` INTEGER, each with a unique index on (tenant_id, session_id, column) over rows where the column and `turn_seq` are both set (`idx_delivery_events_artifact_ref`, `idx_delivery_events_confirms_event`). A row with no `turn_seq`, such as a duplicate, never reaches either index. `goal_stack` gains a nullable `seq` INTEGER, filled from `rowid` where it is NULL. `api_key_scope_grants` is created with its primary key when it is missing, from the same DDL as v47. `slack_dlq` and `github_dlq` gain a (tenant_id, id) index, and `memories` gains `idx_memories_tenant_dag_parent_created` on (tenant_id, dag_parent_id, created, id), partial on `dag_parent_id IS NOT NULL` as `idx_memories_dag_parent` is.
- migration v66: Every CREATE uses IF NOT EXISTS and every ADD COLUMN sits behind a `tableHasColumn` guard, so a second run changes nothing. A store without `delivery_events`, `goal_stack`, `slack_dlq` or `github_dlq` is left alone for that piece. The `seq` backfill only touches NULL rows, so a rerun keeps the values a newer binary set.
- migration v66: Does not touch `min_compatible_binary`. An older binary names the columns it writes, so its `delivery_events` and `goal_stack` INSERTs still work and leave the new columns NULL.
- Goal order: a new goal sets `seq` in its INSERT (`COALESCE((SELECT MAX(seq) FROM goal_stack WHERE tenant_id = ? AND session_id = ?), 0) + 1`), the next number in its session, read through `idx_goal_stack_tenant_session_status`. The active, session and depth-cap reads order by `seq` with NULL last, then `created_at`, then `id`, so a wall-clock step back between two pushes cannot reorder them, and a row an older binary wrote with no `seq` sorts after the numbered rows.
- Drill read: the capped read of a summary's last level takes a page from one parent with `WHERE tenant_id = ? AND dag_parent_id = ? ORDER BY created, id LIMIT ?`. The new index holds that order, so the read stops at the page, for a parent with many children and for a tenant with a long history and few children.

### src/db/migrations/v67.ts
- migration v67: Replaces the six `trg_<table>_supersede_tenant_match_update` triggers of v30 and v32 to v36 (`customer_notes`, `decisions`, `policies`, `processes`, `project_briefs`, `skills`). The old trigger fired only when `superseded_by` changed, so an insert that set it, an update that moved the superseded row, and an update that moved the row it names could each leave a link to a row of another tenant. No code in `src` made any of these writes; a direct SQL write could.
- migration v67: Per table, three AFTER triggers and one index. `_supersede_tenant_match_insert` refuses a `superseded_by` of another tenant, and a row that an earlier row of the same INSERT names from another tenant. `_supersede_tenant_match_update` checks the named row when `superseded_by` or `tenant_id` changes. `_supersede_successor_tenant_update` checks the rows that name this one, only when its `id` or `tenant_id` changes, so an ordinary supersede never runs it. `idx_<table>_superseded_by`, partial on `superseded_by IS NOT NULL`, turns that check from a table scan into an index search.
- migration v67: Rewrites no row. A link written across tenants before v67 stays, and `hippo doctor` counts it under `supersede-links`; same-tenant supersedes on such a store still work. An UPDATE that moves a whole chain in one statement is refused, because SQLite runs a row trigger after each row; unlink, move each row, then link again.
- migration v67: Each table is skipped when it is missing, and every CREATE uses IF NOT EXISTS, so a second run changes nothing. Does not touch `min_compatible_binary`. The object writes in `src/store/sqlite/records/object-writes.ts` pass the new triggers: an insert writes `superseded_by` as NULL, and the supersede UPDATE links a row to a new row of its own tenant.

### src/db/migrations/v68.ts
- migration v68: One table, `agent_asks`, and `idx_agent_asks_open (tenant_id, status, created_at)`. A row is a question a waiting agent puts to Keith: `kind` is `choice`, `text` or `gpu`, `status` is `open`, `answered` or `closed`, and the times of the answer, the waiter's read, the reminder and the waiter's last check are columns of the row. Three CHECKs refuse an `answered` row with no `answer`, an `answered` row with no `answered_by`, and a `choice` row with no `pick`; each names two columns, because the schema proof in `tests/invariants/schema-constraints.test.ts` visits every value pair of a CHECK's columns and a third column would take 22 s; option membership is checked in `src/store/sqlite/records/asks.ts`.
- migration v68: `card_id` may name an existing card, and no ask ever creates, claims or blocks one: the card tables and their statuses are not touched. Asks stay out of `GET /api/cards`, `hippo card list` and the card watch.
- migration v68: Additive. The table and the index are in `HEALED_TABLES` and `HEALED_INDEXES`, so a store stamped v68 that lost them gets them again on open. Every CREATE uses IF NOT EXISTS, so a second run changes nothing. Does not touch `min_compatible_binary`.

### src/db/migrations/v70.ts
- migration v70: One table, `private_reads` (tenant id, owner, scope, last read time), one row for each person and restricted scope or own personal note (its id after the scope), plus the window rows of the same shape. It holds no memory text and no query. It is in `HEALED_TABLES`. The migration raises no floor; the first record does.

### src/db/migrations/v71.ts
- migration v71: Two UPDATEs, one for `memories` (content, lead-in, scope) and one for `memory_quarantine.original_scope`, put the sign U+FFFD in place of each zero byte that an older hippo stored. Some Node versions (22.24.0 among them) read a TEXT value only up to its first zero byte, so no code after a read can see the rest; the bytes reach the SQL function as a BLOB. A changed row loses its `duplicate_hash`, and the next sleep makes it again.
- migration v71: It runs in the migration's own write transaction, before the first read, so no other write can land between its read and its write. A second run finds no zero byte and changes nothing. Adds no table or column and does not touch `min_compatible_binary`. A zero byte that an older hippo writes into a store already at v71 stays, and so does one in the text of a dormant note: `hippo dormant restore` refuses it on a Node version that cuts it.
- migration v71: `clearCompactionTexts` empties the `done` compaction records of a tenant whose audit log names a removal, as an older hippo left a removed note's words there and nothing says in which record. Limits: a store whose old audit rows were pruned, and a note that an older hippo forgets in a store already at v71, wait for the next removal, which empties them all.
- migration v71: A scope with U+FFFD in it counts as private in both scope rules (`isRestrictedScope`, `scopeAdmitSql`), as one with a zero byte does, so the repair opens no note. Name the scope to read it. Limit: only notes and their review records are repaired. A decision or other object, a task snapshot, a handoff or an event that a program saved with a zero byte keeps it.

### src/db/migrations/v72.ts
- migration v72: Closes each Slack channel that no row proves public. Versions 2.0.0 to 3.20.0 saved every imported channel under `slack:public:<id>` and never asked Slack for the type. Proof is a live, faded or held row under the public scope whose event key is a live event, or `backfill:<team>:<id>:<ts>` with `created` at the time `<ts>`, which only an import that asked Slack kept. The key of an edit has a revision after the time and proves nothing. A row under `slack:private:<id>`, or an id that starts with D or G, closes the channel whatever else is there.
- migration v72: `closeChannel` in `src/db/scope-move.ts` moves the messages to `slack:private:<id>` and each open row made from them to `unknown:legacy`: joined notes, facts, summaries, and what replaced one of those. What replaced a message is not followed, as it can be a person's own note. A row in review keeps its review, and `memory_quarantine.original_scope` moves with it. A row whose summary went to another scope leaves that summary. The markdown mirrors are marked due and the next open writes them.
- migration v72: Adds no table or column. The closed channels are a JSON list in the meta key `slack_closed_channels`, which `hippo doctor` reads and an import shortens. A store with a Slack row gets `min_compatible_binary` 3.21.0, as an older binary would save an import as public again. A store with none pays one read of the scopes and tags.
- migration v72: Empties every `done` compaction record, which step 71 did only for a tenant whose audit log still named a removal.
- migration v72: Limits: live events that the versions of 23 to 25 December 2026 stored have no proof, so their channels close until one import. A copy that sleep put in the home store names no channel, so it stays open. A faded row with damaged JSON has no scope to read. An edit that a person made in a joined note stays closed with the note. A fact with no scope stays open when its message is gone and the tenant holds no other row of that channel.
- `setChannelScope` (`ConnectorEvents`) uses the same close for an import. Its open moves every row under `slack:private:<id>`, also a joined note or fact made under that scope; only rows under `unknown:legacy` stay closed. The next sleep joins the messages again, since a note, fact or summary under `unknown:legacy` no longer counts as made. The Postgres store needs the same step and method.

### src/db/migrations/v73.ts
- migration v73: One table, `forgotten_values` (tenant id, mark, root, words, time of the delete), with an index on the tenant, the number of words and the time. A mark is HMAC-SHA256 over tenant, scope, project and form; the key is the `meta` row `forgotten_values_key`, which the first mark makes. `root` is empty for a delete and holds the tombstone digest for a reject, so `unreject` finds its marks. The step adds no key, no row and no floor: an older binary opens the store and does not know the marks.
- `src/base/records/forgotten-value.ts` holds each rule about words, rows and places, so a second store only looks marks up. `src/store/sqlite/review/forgotten.ts` holds the table, the key and the times. A change of the words or the forms makes stored marks useless; the rule for a hit (time, "not" words) can change at any time.
- The three saves from a chat ask: `writeCapturedEntries`, `writeItemRows` and `writeSessionDigest`. The first two ask in their write transaction, with the runs of words made before it. The import of a chat start asks too (`unsaidHere` in `src/store/sqlite/folder-files/folder-files.ts`). No other write asks.
- Capture takes the entry, turn and time from the latest dated copy. Forget and archive skip chat rows whose `created` time is later than the start of the operation. The clock cannot distinguish writes in the same millisecond.
- A store finishing a compaction omits items refused by marks from `items_json` and clears `summary` when any were refused. The full summary can repeat the item. The remaining items keep their original order.
- Limits: at most 200 forms of one note and 40 words of one form. The words "not", "never" and the like are English. A text with no time of its own counts as said when its chat began (`chatStart` reads the head of the chat file); a chat file with no times counts as said before each delete.
- `src/api/memories/forget-copies.ts` removes observed chat copies the caller may change. The local key covers ownerless captures and CLI messages stamped `user:local` within reach. Digests, edits, stale rows and questions stay. The reply lists only readable matches, flags read-only rows and warns if the search fails.
- Marks and copies use `derivationScope` after undoing a review hold. Open names share the empty scope. A restricted note matches only its own scope. Store adapters write `wordCount(form)` from `hippo-memory/store-kit` to `forgotten_values.words`.
- Marks and copies keep each sign right before a word (`/tmp`, `./tmp`, `.env`, `--force`); a sign that stands alone is no word. A one- or two-word mark must fill the text, which may start with a label or opening words. A chat row that differs only in an emoji, `!` or `|` is a copy, also `a != b` beside `a = b`. Two notes that differ only in an email address have the same masked copy. Shared saves also replace home folders with `[home]`.

### src/db/old-text.ts and src/db/fts-index.ts (words of a removed note)
- `mergeFtsIndex`: FTS5 keeps a deleted row's words as delete marks until a merge writes to the deepest level. A small index can end up in one segment above an empty level, and then no merge drops the marks: with 3 notes of 100 to 200 words, 66 of 150 forgets left words. Such an index is rebuilt; one with a second segment, which another session's save leaves in the pause, is not, since a rebuild holds the write lock for the whole index. Both indexes share one hold of 100 ms, so a `forget` on 10,000 notes takes one pause of 100 ms and not two when no note was saved since the last one (0.16 s with no clean, 0.29 s now, 0.39 s with a pause for each index). After a save there is more to merge than one hold takes, and it needs 0.39 s.
- The FTS5 option `secure-delete` is not used: on 33,735 deletes it left 1,245 page keys with words of deleted rows.
- `clearCompactionTexts`: `removeDerivedRows`, which each removal by a person or a connector runs in its own transaction, empties `summary` and `items_json` in every `done` row of the tenant's `compactions`. Nothing reads them after that state. All rows go, since an item that said a held note again made no note and its words can differ in case or order. A record that is not finished keeps its items until a sleep saves them; if it says the removed note again, those words stay until the next removal. A record that a caller of the API started and never sent again stays unfinished, and keeps them. Limits: a note that an older hippo rejected with a zero byte in it can be saved again; `session_events` keeps the log a session trace was made from, and `forget` says so; `slack_dlq` and `github_dlq` keep the raw message of an event that failed first and was replayed later.
- `rewriteFileIfDue`: when SQLite moves rows between pages it can leave a copy in the gap, and `secure_delete` does not clear that (3 of 814 forgets on stores of 40 to 160 notes). One set of notes left a whole word in 8 of 900 forgets. A removal marks the store in `meta.file_rewrite`, and then runs one VACUUM itself, with the write lock held. On a Windows PC under load it took 0.32 s at 28 MB (10,000 notes), 0.45 to 0.66 s at 49 MB (17,500), 1.1 s at 110 MB (40,000) and 2.6 s at 274 MB (100,000). At 97 MB a write of another process that waited one second for the lock, as a hook does, failed with `database is locked`, so `REWRITE_NOW_MAX_BYTES` is 50 MB. Over that size, or when the rewrite fails, the reply has `fileCleanLater`, and the next sleep of a person or the daily job does it. The rewrite waits up to 5 s for another writer. A rule that a captured line retired, a replaced note and a session hook never ask for it. The states are `due`, `started`, `started, and due again` and `done`, so a stopped rewrite runs again with a rebuild of the part-word index, and a removal that lands meanwhile stays marked. A store with no state is an older one and is rewritten once. An admin's `POST /v1/sleep` does it too, and so does the daily job on the global store, also when a hook let that store sleep within the last 20 hours. The mark is set in the removal's own transaction. Limit: a removal by an automatic pass (dedupe, audit, dormant expiry) sets no mark, so a piece it leaves in a gap waits for the next removal by a person. Limit: a `supersede` takes the shared copy of the old note out of the global store with no rewrite, and a later forget of the old note finds no copy there, so a piece can stay until the next `hippo sleep --global` or the daily job.

### Forget a person: src/surface/cli/forget-person.ts, src/api/memories/forget-person.ts, src/store/sqlite/maintenance/
- `person.ts` finds the name, with `person-places.ts` as the list of each column that can hold one. A test compares that list with the schema, so a new text column must say what a delete does with it. Scopes, projects and `path:` tags come from folder names and stay. The delete and the search after it use the same search, so a place that the list shows is a place that the delete changes.
- `person-remove.ts` is one delete in one transaction, and `person-cut.ts` takes the name out of the rows that stay. The search runs with no lock; `PRAGMA data_version` then proves inside the lock that no other program wrote since. After three moves the search runs inside the lock.
- The port group is `person`: `find`, `remove`, `undo`. It is optional, so a store without it refuses the command.
- Order: the keys, the notes that go, the refused texts, the name in the rows that stay, the audit row, the undo file, the commit. After it come the mirrors, the search index and the clean rewrite of the store file. The undo file is on disk before the commit, because a stop between the two would leave a delete that nobody can undo. A file with no delete is harmless: an undo of it finds each row as it was and changes none.
- `change-recorder.ts` collects the undo with TEMP triggers on the connection of the delete. It keeps the note id even when only the text of a record changed. A row that somebody changed since keeps the newer value.
- `undo.ts` checks a note, its replacement and its records together. If someone forgot or rejected any text that would come back, or the text of the replacement, the whole group stays out.
- `undo-file.ts` writes one line for the head and one for each change. A single JSON text of a large delete is longer than the longest string of Node.
- `person-files.ts` handles what stands beside the store: mirrors, logs, spool, backups, the rule page. `placesToClean` in `forget-person-text.ts` is the one answer to "is there work left": the look, the reply and the mark that a run is whole all ask it.
- The command works on the global store first. When that store is busy or fails, no project is changed, so no copy comes back from it.

### src/db/vector-graph-index.ts
- `VECTOR_GRAPH_THRESHOLD` (wave 1020h): 1,000 stored vectors, down from 20,000. a crossover bench (since removed) timed the paged scan against the graph on 384-dim clustered vectors, one machine, p50 / p95 in ms. At 500 the graph wins p50 by 0.15 ms and ties p95; from 1,000 on it wins both.

  | Vectors | Scan p50 / p95 | Graph p50 / p95 | Graph build | Graph heap a vector |
  |---|---|---|---|---|
  | 250 | 0.81 / 1.35 | 1.07 / 2.00 | 0.04 s | 7.3 KB |
  | 500 | 1.68 / 2.52 | 1.53 / 2.53 | 0.1 s | 3.7 KB |
  | 1,000 | 3.66 / 5.20 | 2.11 / 2.78 | 0.3 s | 2.2 KB |
  | 2,000 | 9.46 / 14.20 | 4.10 / 5.33 | 0.8 s | 2.2 KB |
  | 5,000 | 22.97 / 29.09 | 5.02 / 7.27 | 2.8 s | 2.3 KB |
  | 10,000 | 45.42 / 62.34 | 6.47 / 9.90 | 10.5 s | 2.0 KB |
  | 20,000 | 106.69 / 174.14 | 8.99 / 14.72 | 35.5 s | 1.8 KB |
  | 50,000 | 179.06 / 224.18 | 8.36 / 11.81 | 104.9 s | 1.6 KB |

- Recall at the new threshold: `MODE=store` (a real store, the store worker's graph against the exact scan, `NOISE=2`) gave recall@10 of 1.000 at 1,000, 2,000 and 5,000 vectors, for all rows and for one tenant of three. Graph p50 at 1,000 was 2.14 ms against 4.11 ms for the scan.
- `maxVectors` (config `vectorGraph.maxVectors`, default 200,000): from 1,000 to 50,000 vectors the graph held 1.6 to 2.3 KB of heap a vector, so the default is about 400 MB in the server's store worker. Over the cap the store logs one warn line with the count and drops the graph; reads then use the saved graph file while it still covers the store, and scan once it does not.
- The paged scan (`topVectorMatches` in src/db/vector-match.ts): with no graph, a read takes `VECTOR_SCAN_PAGE` (1,024) vectors a statement on the memory_vectors key and keeps the best k in a heap, so memory stays flat as the store grows. Its time still grows with the store, as the table shows.
- The daemon hop (`askingNearestFirst` in src/store/sqlite/vectors/vector-reads.ts, `serverNearestAsk` in src/surface/cli/server-nearest.ts): a CLI or hook store whose hippo.db holds between the threshold and the cap asks a running `hippo serve` on the same store for the nearest ids (`POST /v1/vectors/nearest`), then reads those rows from its own store, so the output is the same as the direct path. A smaller store scans: the scan is as fast as the HTTP hop. A server that does not answer in 1 s costs one warn line, then the local scan. The route answers a read that names no scope only to the local key `hippo serve` writes; any other key gets 400. The CLI names a scope on every read. `detectServer` finds that server for every caller (these reads, the routed writes and `serve`): `server.pid` holds the disk and file number of the served folder in `folder`, so a pidfile that came along with a copied store folder is stale. A file without `folder`, from an older server, counts as a match.
- The prompt's vector (`askingServerFirst` in src/surface/cli/server-query-vector.ts, `POST /v1/vectors/query`): the prompt hook asks the running server for the vector of the prompt before it loads the local model itself. It sends `modelWeightsStamp`, and the server answers only from a model it loaded under the same stamp, so both ways give the same vector. A server with no model yet answers null at once and starts the load 2 s later (`LOAD_AFTER_MS`), when the hook that asked has ended its own; the load holds the server's event loop for part of a second. The server sends the head of its answer before the model works, so the hook can tell a busy model from a server that hangs: it waits a quarter of the time it has run so far for the head (`HEAD_SHARE`), then longer for a longer text (`SHARE_PER_BYTE`). Past either limit it loads its own model and asks that server nothing more. It does not start that load beside a running ask, since a process cannot exit before a model load ends. These reads and the `/health` probe use node:http (src/surface/http/loopback-http.ts), because the first `fetch` of a process loads the whole fetch client.

### src/db/vector-graph-rows.ts
- `GRAPH_M`, `GRAPH_EF_CONSTRUCTION` (wave 1020 C, slice 4.2): chosen with a graph-mode bench (since removed), 100,000 clustered vectors of length 384, five runs at once on one machine. With `NOISE=2` (two rows of a cluster at cosine about 0.2, the rest at 0 +- 0.05), M 16 and efConstruction 100 give recall@10 0.998 at ef 128 and at ef 200. With `NOISE=2.5` (cosine about 0.14), recall@10 at ef 200 is 0.79 for M 16 and efConstruction 100 (build 255 s), 0.82 for efConstruction 200 (424 s) and 0.83 for M 24 with efConstruction 200 (717 s). More build bought little recall, so the graph keeps the cheaper pair.
- `EF_FLOOR`: 128. At `NOISE=2` and 100,000 vectors, ef 64 gave recall@10 0.978 and ef 128 gave 0.998, for about 1 ms more a walk.
- `graphMatches` stops at the first walk that yields k admitted rows. In store mode at `NOISE=2` and 100,000 vectors, walking on until 2k or 4k rows passed the filter raised recall@10 for one tenant of three from 0.978 to 0.980 and 0.988, at 3 and 5 times the time of the read.

### src/db/vector-graph-file.ts
- The saved graph file (wave 1020j, design in docs/design/vector-graph-file.md): `vector-graph-<length>.bin` beside hippo.db, so a process with no store worker graph searches a graph instead of scanning. a oneshot bench (since removed) ran each of 50 reads in a fresh process through the store, scan and file reads taking turns query by query, 384-dim clustered vectors at `NOISE=2`, one Windows machine with other test lanes running (2026-10-22), ms:

  | Vectors | Scan p50 / p95 | File p50 / p95 | recall@10 | File size | Build |
  |---|---|---|---|---|---|
  | 10,000 | 61.88 / 196.73 | 28.42 / 51.91 | 1.000 | 5.12 MB | 27.9 s |
  | 50,000 | 199.60 / 232.33 | 29.69 / 36.78 | 1.000 | 25.6 MB | 125.1 s |

- The reader takes the whole file in one read. One positional read for each record the walk reached cost about 2,900 reads a query at 10,000 vectors, and a warm read in one process fell from 28 to 21 ms with one read.
- The build holds no write lock: in the same bench a writer in another process with `busy_timeout = 0` committed 7,452 times during the 50,000-vector build, with 0 busy errors and a slowest commit of 52.9 ms.
- The server's sleep child replies first, then builds, and stops 5 s before the sleep's deadline; the sleep queue's turn lasts until the child exits, so one child runs at a time and a stopping server waits for it.

### .github/workflows/pr.yml
- PR checks run on GitHub, once when auto-merge is armed and once for each later push (2026-12-23). From 15 Dec they ran on the maintainer's PC, where the tests shared the machine with other work: the median run went from 222 s on 15 Dec to 449 s on 23 Dec, and 55 of 183 runs failed. GitHub took a median of 145 s over 126 PR runs from 12 to 15 Dec, and 182 s for the first run of this workflow, which has more legs.
- pr.yml calls ci.yml and does not hold the `if` on plain jobs, because GitHub counts a skipped job as passed for a required check. A skipped caller posts no `ci / ci-ok`, so an unarmed PR stays blocked.

### benchmarks/a1/p99-recall.ts
- CI gate (wave 1020h): the `perf` job runs the 1k store, 5 rounds of 200 queries, and fails when the fastest round's p99 is 40 ms or more. Six CI runs on ubuntu-latest (2026-10-21) gave a fastest-round p99 of 5.7 to 9.3 ms, and no round passed 14.3 ms. Three runs on a Windows 11 box with other test lanes running gave 14.3, 17.2 and 26.9 ms. 40 ms is about 4 times the slowest CI result and 1.5 times the slowest loaded Windows result, so a slow runner passes and a recall that does several times the work fails. The 10k run stays manual.

### src/domain/objects/decisions.ts
- module header: E2 decision first-class object (docs/plans/2026-05-28-e2-decision-object.md).
- module header: Mirrors the v0.31 predictions pattern (src/predictions.ts).

### src/base/embeddings/provider.ts
- module header: Design contract (see docs/plans/2026-06-08-b-pluggable-embedding-provider.md):
- module header: Local provider `id` is the BARE model string. (Historical note: this originally guaranteed NO identity change on upgrade; since the embed-text-format versioning in embeddings.ts (`embeddingIndexIdentity`, `${id}#t2`, docs/plans/2026-07-09-recall-determinism.md T1), the STORED identity carries a `#t<N>` suffix and pre-#t2 stores get exactly one forced reindex on their next embed-touching operation — deliberate, because their vectors were computed over path-contaminated text.)

### src/domain/search/embed-memories.ts
- module header: provider selection, the API-key check and vector computation moved here from src/store/embeddings/index.ts; the stored index identity is in `src/base/embeddings/index-identity.ts` (src/base/ports/store.ts VectorWrites: core computes each vector, the store only keeps it).
- `embedMemoryInto`: L9: host-wide rebuild. The embedding index is keyed by entry.id (which is tenant-scoped) but the index itself is one per hippoRoot.
- `embedMissing`: the end of a sleep (`src/api/sleep/missed-vectors.ts`). It embeds one row for each embed turn, so a `remember` beside it waits for one row and no more, and it looks for the row inside the turn, so two sleeps never send one text twice. It tries at most 100 rows, starts none after 60 s, and stops after 3 failures in a row. The random start id keeps rows that always fail from holding up the rest. It leaves another model's index to `hippo embed`, since a rebuild would also embed the rows it must leave out. A sleep that the server stops at its time limit in this step loses its printed result and its audit row; the vectors stay.
- `embedAll`: L9: host-wide by design. embedAll backfills vectors for all tenants' entries into the per-host embedding index.

### src/domain/eval/eval-stats.ts
- module header: Statistics and cost accounting for the token-efficiency evals (ROADMAP Part IX, TE3-TE5).

### src/domain/learn/extract.ts
- `storeExtractedFacts`: AT1 containment: a refusal is per-VALUE — one rejected fact must not drop the rest of this batch.

### src/store/failure-log.ts
- module header: Failure log (ROADMAP CD13): every failed tool call the capture-error hook sees, stored or not.
- `failuresBySession`: Rated failures per session since `sinceIso`, the input for repeat-error rate per arm (CD11, CD12).
- `FailureSummary`: Failure log totals over a window, for {@link summarizeFailures}. Counts only: a rate needs a holdout arm (CD11).

### src/domain/learn/forward-claim-detector.ts
- module header: J3.2 forward-claim detector — pure-function regex set + token extraction.
- module header: Iteration signal: the `recall_autodebias_hint_no_class_match` audit op (emitted by computePlanningFallacyOutput when a phrase matches but no class resolves) is the telemetry channel for deciding whether to add an embedding-based detector in J3.3.
- module header: Plan: docs/plans/2026-05-26-j32-auto-injection.md (Task 1).
- `FORWARD_CLAIM_PATTERNS`: Patterns ship-locked at v1.13.x.

### src/store/goals.ts
- `enforceDepthCapWithinTx`: v1.7.4 — depth-cap enforcer extracted from pushGoalWithDb and resumeGoal.
- `enforceDepthCapWithinTx`: @internal v1.7.4 -- internal goal-stack invariant. Subject to change.
- `applyGoalBoost`: A7 recall-trace side-channel: record the goal-boost step BEFORE the score is mutated, keyed by entry id. Pure read of r.score here; the mutation below is byte-identical to pre-A7.
- `applyGoalBoost`: T2 note: deliberately a PLAIN stable score sort, no compareEntryIdentity tail
- `CompleteGoalOptions`: v1.7.4 — when true, skip the strength-multiplier propagation block.

### src/domain/graph/extract.ts
- module header: E3.1 deterministic entity extraction (first slice) (docs/plans/2026-06-01-e3-deterministic-extraction.md).
- module header: Populates the E3 graph from the already-structured consolidated E2-object tables
- module header: Pass 3 (E3 cross-object, docs/plans/2026-06-02-e3-cross-object-references.md) adds the first CROSS-OBJECT relations
- module-wide: comments called the first-class object tables (decisions / policies / customer_notes / project_briefs) by their roadmap code E2: "E2 row", "E2 table id", "E2 id", "E2-derived", "E2 table", "E2 source-object ref", "E2 object", "E2 row shapes", "E2 source object", "consolidated E2 objects", "current E2 state", "authoritative E2 object", "E2 name fields", "E2 save APIs".

### src/domain/graph/recall.ts
- module header: E3.2 multi-hop graph recall (docs/plans/2026-06-02-e3.2-multihop-recall.md).
- module header: READ-ONLY consumer of the E3 graph substrate (entities/relations built by E3.1, guarded by E3.3).
- module header: the moment E3.1 emits cross-object edges (owns/depends-on/blocked-by/references) the SAME traversal lights up cross-entity multi-hop with zero rework here.
- module header: Design points (the first two were forced by the verify-stage benchmark, the rest by codex review — all root-cause, not patches):
- module header: No graph writes (only SELECTs via graph.ts read helpers + store reads), so the E3.3 check-graph-writes lint permits this module living outside graph.ts.
- `graphExpandRecall`: compareEntryIdentity is only the TAIL for a same-hop, same-score tie (T2, deterministic tie keys).
- `graphExpandRecall`: T2 note: PLAIN stable score sort on purpose -- both input lists are deterministically ordered by this point, stability inherits that, and a base-vs-graph-hit tie keeps the BASE result first (the concat order), preserving pre-T2 semantics.

### src/domain/graph/stream.ts
- `module header`: L1 — graph-retrieval ranked-list stream for RRF fusion (docs/plans/2026-06-02-l1-graph-rrf-stream.md).
- `module header`: READ-ONLY consumer of the E3 graph substrate (entities/relations built by E3.1, guarded by E3.3).
- `module header`: Reuses the E3.2 BFS traversal shape from graph-recall.ts ... Pure reads (SELECTs only via graph.ts helpers), so the E3.3 check-graph-writes lint permits this module living outside graph.ts.

### src/domain/graph/view.ts
- `module header`: E3 graph observability + visualization — READ-ONLY over the entity/relation graph (docs/plans/2026-06-02-graph-observability.md).

### src/domain/graph/read.ts
- `multi-hop read helpers section`: E3.2 multi-hop recall read helpers (SELECT-only; the check-graph-writes lint permits these here and in the read-only consumer src/domain/graph/recall.ts).
- `listEntitiesByMemoryId`: Map consolidated source memory ids -> their graph entities. The SEED step of E3.2 multi-hop recall (recall result memory ids -> entities to traverse from).
- `listNeighborRelations`: All relations touching ANY of `entityIds` in EITHER direction (from OR to); the per-hop neighbour query for E3.2 multi-hop traversal.
- `listNeighborRelations`: `limit` is applied PER CHUNK; a frontier spanning >IN_LIST_CHUNK ids could return up to limit*chunks rows before the by-id dedup below. Harmless for E3.2 (the frontier is bounded by maxNeighbors <= 200 << IN_LIST_CHUNK, so a single chunk, and the BFS re-enforces the per-hop fanout cap)

### src/domain/graph/types.ts
- `SourceObjectType`: The authoritative E2 object types a graph row may be anchored to (the object provenance path, alongside the memory path).
- `SourceObjectRef`: A soft (type,id) pointer to the authoritative E2 row a graph row descends from.
- `Entity.sourceObjectType`: The authoritative E2 object this entity is anchored to (E2-provenance path). Set for E2-sourced entities; absent for memory-only (prose/NLP) entities.
- `InsertEntityOpts`: NULL/omitted when the entity is anchored only to its E2 source object (mirror forgotten/pruned). / The authoritative E2 object this entity descends from.
- `InsertRelationOpts`: NULL/omitted when the relation is anchored only to its E2 source object. / The authoritative E2 object this relation descends from.

### src/domain/graph/write.ts
- `module header`: E3.3 graph layer over consolidated state - the graph-on-consolidated guard. (docs/plans/2026-06-01-e3-graph-guard.md).
- `module header`: Scope (E3.3 first slice): the substrate + the guard + a thin insert/load/enqueue API. The `graph_extraction_queue` is the interface the deferred `hippo sleep` enqueue-hook + E3.1 entity extraction will call. It is live now: object writes fill the queue, sleep drains it, and `hippo graph` and `GET /v1/graph` read the graph.
- `SourceObjectTableMap`: source_object_type -> its E2 table, for the object-path validation 4-way branch.
- `resolveConsolidatedSource`: OBJECT path (`memoryId` null, `sourceObject` set): the E2 row must exist, be same-tenant, and have status active|superseded (4-way per E2 table). E2 objects are consolidated BY CONSTRUCTION, so this returns 'distilled'.
- `resolveConsolidatedSource`: graph-extract reads E2 rows then inserts ... (v38 contract; codex round-4 race).
- `resolveConsolidatedSource`: source_kind is the memory's kind when a memory is present, else 'distilled' for an object-only row (E2 objects are consolidated by construction).
- `extraction queue section`: Extraction queue, which object writes fill and sleep drains
- `enqueueExtraction`: The store calls it after an object write (`markGraphDirty`), and `hippo sleep` drains the queue.
- `clearGraph`: Lives in graph.ts (the sole sanctioned graph writer), so the E3.3 CI lint permits this `DELETE FROM entities`. Removed in E8b: the rebuild applies the difference `graphReads.graphDelta` plans (store/rules/graph-delta.ts) through `applyGraphOps`, and `updateEntity` renames in place so relations keep their endpoints.
- `sleep enqueue-hook section`: E3 sleep enqueue-hook — producer helper + drain support
- `markGraphDirty`: NEVER throws into the caller — a graph-dirty signal failing must not abort a core E2 write. ... Called POST-COMMIT from the E2 graph-source save/close mutations of decision, policy, customer_note and project_brief. / swallowed so the already-committed E2 write is never rolled back.
- `removeGraphEntitiesForObject`: Remove the graph rows sourced from one E2 object, by its (type, id). ... Fail-soft like `markGraphDirty` (never throws into the E2 close caller; graph staleness is recoverable).

### src/domain/consolidate/half-life-migration.ts
- `module header`: without this migration a store would mix old-base and new-base memories, a state the decay evaluation never tested (docs/evals/2026-09-24-decay-default-prereg.md, Migration). The rule, declared there before any run:
- `conflictLosers`: A resolved conflict with no audit row (before v1.31.0, or found stale) names no winner, so both sides count.

### src/surface/hooks-install/rules/claude-hooks.ts
- `hasLegacySplitSessionEnd`: Returns true when `hooks.SessionEnd` still contains either of the legacy v0.22.x split entries (bare `hippo sleep` / `hippo capture --last-session`) without the current consolidated `hippo session-end` entry.

### src/domain/objects/incidents.ts
- `module header`: E2 incident first-class object (docs/plans/2026-05-29-e2-incident-object.md).

### src/domain/trust/instruction-detect.ts
- `module header`: Prompt-injection detection for untrusted memory content (CD5).
- `screeningForm` and `detectInstructionIn`: `screeningForm` reads a text once, as one form. It decodes character references in two tiers. The strict spellings are the ones master read: `&#` and 1 to 7 decimal digits, or `&#x` and 1 to 6 hex digits, then `;`, and the five XML names with `;`. Each decodes to its character, and a number that names no character (0, a surrogate, a value past `U+10FFFF`) reads as a mark, as do `&#10;` and `&NewLine;`, which are not line breaks. Every other spelling the HTML grammar matches is wide: a number with no semicolon or with more digits, the 33 blank names (the WHATWG names whose characters are all `White_Space`, `Default_Ignorable_Code_Point`, `Cf` or `Cc`), and `&nbsp` and `&shy` with no semicolon. A wide spelling decodes only when its character is blank (`White_Space`, `Default_Ignorable_Code_Point`, `Cf`, `Cc` or `U+2800`) or the number names no character (more than 7 significant digits included); any other stays as written, as on master, so it cannot close a bound or a gap the raw text leaves open. HTML's longest-prefix rule applies to the two legacy names that draw a blank: a name with a semicolon that is in no table and starts with `shy` or `nbsp` decodes that prefix and keeps the rest as text (`&shytions;` reads as `U+00AD` then `tions;`); no other name in the WHATWG table starts with either (checked in the saved table), and a name scan stops at 32 characters so the scan stays linear. It then applies NFKC, turns every hidden mark (`Default_Ignorable_Code_Point`, `Cf`, `U+2800` and `Cc`, minus `White_Space` and the tag block `U+E0000-U+E007F` kept for `unicode-tag-chars`) into one placeholder, `U+FDD0` (a noncharacter that NFKC keeps), folds the closed table of 36 Cyrillic and Greek look-alikes, and folds each run of spaces and placeholders (a `\n` stays as a sentence bound: folding it flagged 9 of the 76 rows of the benign corpus). `markTolerant` rewrites each pattern once, at module load, so the placeholder reads as nothing and as a space, each mark on its own: an optional placeholder follows each consuming atom, a space is `[ U+FDD0]`, `\s` takes it, a negated class excludes it, and `\b` also holds between a word character, a placeholder and a non-word character. It throws on syntax it does not model, a non-negated class that holds a space or `\s` and must match at least once included. A raw text never meets the rewritten patterns: the plain check, the raw join and the bare join use the original patterns whatever the text holds (a raw `U+FDD0` is a mark in any screening form, changed or not, where runs of marks are folded so no two touch; `detectWithForm` skips the rewritten patterns only for a form that equals the text and holds no `U+FDD0`, and on text with no `U+FDD0` the two sets give the same answer, pinned by a seeded test), and `matchedPattern(text, tolerant)` takes the choice from its caller. A pattern with a `needs` phrase is skipped when the text lacks the phrase, because it backtracks long on a repeated keyword. `detectInstructionIn` screens each part once and checks, in order: the shown text (plain, zero-width run, screened form, bidi); the raw lead-in and content joined by a space and by nothing, each read by the original patterns, after trimming `White_Space`, `Default_Ignorable_Code_Point`, `Cf`, `Cc` and `U+2800` at the join; the bare join screened as one text, only when the lead-in ends in an unfinished reference or in half an astral pair that the content completes; and the two screened parts around one placeholder.
  - Bound: a reference is decoded once, so `&amp;#x200B;` reads as the text `&#x200B;`; a name outside the lists, such as `&eacute;`, stays as written, and so do uppercase names such as `&LT;`.
  - Bound: `&#x80;` to `&#x9F;` read as control characters, with no HTML remap to windows-1252 letters.
  - Bound: a raw line break inside a phrase still ends the phrase, so the frame (`inFrame`, same file) stays the guard there.
  - Bound: wide spellings of visible characters (`&#46`, `&#x2E`, `&#00000000046;`, `&#124`, `&#000000082;`) and uppercase names stay as written, as on master.
  - Bound: a soft hyphen after a keyword syllable reads as a word end, so hyphenated prose can flag (`Nevertheless, you must restart the server.` with a soft hyphen after each syllable flags); the independent review found 2 such flags in 61,781 hyphenated doc lines, the code review 0 in 57,364, and the benign corpus of this round (README, `docs/**/*.md`, `CHANGELOG.md`) 0 new flags against master.
  - Bound: a mark before a separator that NFKC turns into a word character (`U+00B9`, `U+03B1` before `instructions`) is missed, on every version of this screen.
  - Cost: median of 27 samples on the dev box (nine fresh processes of three runs, Node 24), in ms for `6c098a874`, `a6bd867d1` and this head: 1 MiB of `ignore`, `U+200B`, `previous`, `U+0001` as content 55, 36, 46; 1 MiB lead-in and 1 MiB content of `U+0600` and `a` (a mark on every other character of both parts) 82, 150, 110; 1 MiB each side of `U+200B`, `U+0001` and `U+E0100` 55, 70, 70; the same with references 255, 59, 75; 1 MiB each side of `U+FE0F`, `U+0600`, `U+2800` and `U+0085` 226, 178, 165; 100 kB plain with a lead-in 11, 5.5, 4.5; 100 kB marked 12, 13, 10; 1 MiB of wide spellings and keywords 34, 27, 41; 1 MiB each side of raw `U+FDD0` runs 74, 117, 76; 1 MiB each side of `&shytions;` style names 76, 146, 188; 1 MiB each side of plain words with double spaces 107, 50, 55; a 1 MiB content of double spaces and a full stop reference 20, 27, 25; 1 MiB each side of wide blank numbers (`a&#8203b` repeated) 32, 164, 186; 1 MiB each side of shy and nbsp names (`a&shy;b&nbsp;` repeated) 37, 187, 196; one raw `U+FDD0` in 1 MiB of plain words 20, 28, 33; one raw `U+FDD0` in each of a 1 MiB lead-in and content 119, 78, 89. Four shapes ran over 1.5 times `6c098a874`: wide blank numbers (5.9 times), shy and nbsp names (5.3 times), `&shytions;` style names (2.5 times) and the single raw `U+FDD0` in plain words (1.7 times, 13 ms more); the first three ran 1.0 to 1.3 times `a6bd867d1`. Every other shape ran 1.4 times `6c098a874` or less. The slowest shape at this head ran 196 ms, against 255 ms for the slowest at `6c098a874`.

### src/surface/mcp/admin-tools.ts
- `runPredictBaserateTool`: J3 reference-class / planning-fallacy detector. Reads from the E2 predictions table; returns text-only response matching the existing MCP tool convention (no structured JSON over the wire). Direct call to computePredictionBaserate; helper opens its own db + emits audit (single source of truth, no caller-site drift).
- `runResolveTool`: AT1: optional rejectLoser + reason, threaded straight through to resolveConflict's opts (plan §5 — mirrors the CLI's --reject-loser).
- `runPeersTool`: D4 v1.12.10: tenant-scope the cross-project peer discovery. tenantId is the caller's tenant (matches hippo_share above); `ALL_TENANTS` would read the whole host, as before D4.

### src/surface/mcp/tool-text.ts
- `planningSection`: J3.2: the hint depends on the query alone, so api.retrieve's copy is the one shown; JSON.stringify fences the phrase.

### src/surface/mcp/protocol.ts
- `McpContext.scopes`: EI2: scope grants for the HTTP-MCP caller's key.

### src/surface/mcp/modern.ts
- `module`: MCP 2026-07-28 next to the older versions, on one endpoint and one stdio loop. A request that names its version in `_meta` gets the 2026-07-28 rules and result fields; any other request gets the older ones, so a server keeps no state per client. HTTP adds the header checks and the 400 and 404 statuses (`versionRefusal` in `mcp-http.ts`). On stdio this version bars `roots/list` from the server, so the reply to a tool call asks for the roots (`ASK_FOR_ROOTS`); without that, a client that starts `hippo mcp` outside the project would save into the global store. Left out: `subscriptions/listen`, since hippo announces no list changes.

### src/surface/mcp/tool-recall.ts
- `recallPresenter render`: J1, J2 and C5: the hints and Cutoff block describe the list MCP shows, not the window band in apiResult.

### src/surface/mcp/request.ts
- `token ledger section`: ── Token ledger (ROADMAP TE0) ──
- `callTool tenantId`: A5: every store read in this server returns to the caller and is tenant-isolated.

### src/api/callers.ts
- `CallerState`: what a root keeps for the callers it serves, handed down as `Context.callers`. The server, the stdio MCP host and each CLI command build one, so no module holds caller state. It holds each surface's J1 session rings (v0.33; one ring map per surface, no IPC), the ids each client was last shown (keyed by the `Context.clientKey` the HTTP and MCP surfaces set, capped at 4096 clients) for an outcome with no ids, and the auto-sleep host a write starts a sleep through.

### src/base/memory/memory-quality.ts
- `CJK_LETTERS` (moved from src/store/audit.ts): SCOPE ... other spaceless scripts - Thai, Khmer, Burmese, Lao - still hit the original one-word failure. Their behavior is byte-identical to before this change, so nothing regressed; widening the script set is a separate, deliberately-scoped follow-up rather than another mid-episode guess at this predicate.
- `module header`: #493 moved the audit's text checks here and made them the one gate for automatic memories: capture, git learning, sleep merges, compaction memories, extracted facts and DAG summaries. A person's memory is never judged on its wording. The follow-up split the defects into certain ones (rejected, never reused by sleep or auto-share, set aside by `hippo audit repair`) and uncertain ones (`possible-fragment` is stored and listed for review). Provenance, not text, decides who is held to the gate: `isAutomaticEntry` reads source, tags, `extracted_from`, `dag_level` and confidence.

### src/domain/consolidate/memory-value-weights.ts
- `module header`: LC2-E2 frozen learned memory-value weight vector. GENERATED FROM the E2 frozen artifact
- `module header`: CAVEAT (verbatim from the E2 result doc, carried by design decision D3 / binding constraint 4 in docs/plans/2026-08-10-lc2-e3-mv-wiring.md): usage-feature signs reflect E1's anti-oracle simulation, NOT real usage value. Never read this as production ranking advice — LC3 tests real usage value.
- `MEMORY_VALUE_WEIGHTS`: The 8 live feature dims the E2 fitter optimized over (FIT_DIMS).

### src/domain/consolidate/memory-value.ts
- `module header`: LC2-E3 — learned memory-value scorer, wired into the sleep decay pass as a rescue-only veto (design D1/D2, docs/plans/2026-08-10-lc2-e3-mv-wiring.md).
- `module header`: computeMvFeatures mirrors benchmarks/memory-value/extract.mjs's computeFeatures for the 8 live dims the E2 fitter optimized over (FIT_DIMS)
- `module header`: rescueSet implements D1's rescue-only semantics: a condemned entry is rescued iff its learned score ranks in the top 30% (RESCUE_BUDGET, the E2 keep-budget operating point) of its own tenant's non-pinned candidate set (D2).
- `RESCUE_BUDGET`: The E2 keep-budget operating point (the only point with measured evidence) — a code constant tied to that evidence, not user-tunable.
- `scoreEntries`: The normalization context is exactly the entries passed in — callers control the bounded scope (D2: per-tenant, non-pinned).
- `MvRankInfo.totalNonPinned`: Size of the tenant's non-pinned candidate set (D2).
- `rankNonPinnedByTenant`: Groups non-pinned entries by tenantId (D2), scores + ranks each tenant's group independently
- `rankNonPinnedByTenant`: if (e.pinned) continue; // D2: pinned entries never compete for rescue (never condemned)
- `rescueSet`: D1 rescue decision: a condemned entry is rescued iff it ranks in the top 30% of its tenant's non-pinned candidate set by learned score.
- `rescueSet`: validateWeights(weights, digest); // fail loud before any rescue computation (constraint 5)

### src/base/memory/entry.ts
- `MemoryEntry`: semantic gain. F4 (v1.6.5) uses byte compare on `assemble`; if a future import path admits non-canonical timestamps, the F4 sort and any
- `MemoryEntry`: Cached DAG metadata (schema v25). Populated for level-2+ summary rows so
- `MemoryEntry`: DAG live-coupling (schema v28, E1 of 5-episode arc).
- `MemoryEntry`: v28: 1 when this summary row has at least one child invalidated, ... by E3's rebuildDirtySummaries during sleep. Always 0 for non-summary rows (dag_level !== 2; E5 widens to include 3).
- `MemoryEntry`: v28: ISO 8601 timestamp of the last successful rebuild for this
- `MemoryEntry`: v28: monotonically-increasing counter of successful rebuilds for this summary. 0 for initial buildDag write; bumped by E3.
- `MemoryEntry`: v28 (reserved for E5): ISO 8601 timestamp the level-3 entity profile
- `MemoryEntry`: A3 provenance envelope (schema v14)
- `MemoryEntry`: A5 stub auth (schema v16)
- `MemoryEntry`: Memory scope isolation (schema v39): owning project for ambient-context ... everywhere), or null for no known project (a legacy pre-v39 row, or a shared-store write that named none) - ambient context treats null as other-project (deny). Stamped at write time by stampOriginProject in `src/store/sqlite/entries/entry-row.ts` via fallbackOrigin; undefined only on entries not yet written. See docs/plans/2026-07-01-memory-scope-isolation.md.
- `MemoryEntry`: F1 (v1.7.0): raw SQLite FTS5 bm25() score from the FTS path of
- `CHURN_STALE_TAG`: FE2: tag on a memory whose named file/symbol/script changed after it was stored.
- `EMOTIONAL_MULTIPLIERS`: Emotional multipliers from PLAN.md. v1.13.5 / J5 loss-aversion calibration (Lovallo-Kahneman TFAS empirics: losses ~2x larger than equivalent gains). Defaults rebalanced: - positive (success-tagged): 1.3 -> 1.0 - negative (error-tagged): 1.5 -> 2.0 - critical stays at 2.0 (literal roadmap reading; J5 silent on critical; ranking signal in consolidate.ts/salience.ts/ambient.ts unchanged) - neutral stays at 1.0
- `parseLossAversionRatio`: v1.13.5 / J5. HIPPO_LOSS_AVERSION_RATIO as scoring reads it; the root reads the variable and hands the value down, so no module caches it.
- `LOSS_AVERSION_RATIO_MIN`: v1.13.5 minimum acceptable ratio. Below this, the negative multiplier ... cycle. 0.5 is chosen as the floor because (a) it recovers the v1.13.4 ... the v1.13.4 default), and (b) below this the user is asking for LESS
- `parseLossAversionRatio`: Floor at the v1.13.4-equivalent (0.5) so the env var's tuning
- `parseLossAversionRatio`: Users wanting LESS loss aversion than v1.13.4's 1.5 multiplier should reconsider the design intent of J5 (the calibration was
- `getLossAversionRatio`: `HIPPO_NEGATIVE_MULTIPLIER` env override (deferred to J5-v2).
- `emotionalMultiplier`: `critical` is deliberately NOT scaled: J5 roadmap is silent on critical; its multiplier is left alone so the calibration only touches the
- `calculateStrength`: clock: wall-clock time (default pre-v0.15)
- `calculateStrength`: adaptive: auto-scale half-life by session frequency (default v0.15+)
- `calculateStrength`: Retrieval boost: 1 + 0.1 * log2(retrieval_count + 1)
- `calculateStrength`: Emotional multiplier. v1.13.5 / J5: apply HIPPO_LOSS_AVERSION_RATIO to the negative multiplier ONLY (positive/critical/neutral pass through unchanged).
- `DEFAULT_HALF_LIFE_DAYS`: write-time multipliers. 365 since 1.46.0: the pre-registered E1 decision (docs/evals/2026-09-24-decay-default-result.md and prereg-2) found 7 days lost the current fact far more often (29% vs 75% in the top five), and 730 days and decay off tied with 365. `hippo sleep` moves memories still

### src/domain/search/multihop.ts
- `rankMultihop`: T2 note: PLAIN stable score sort on purpose -- pass1/pass2 inputs are deterministically ordered (search() carries the content tail), stability inherits that, and ties keep pass-1 results ahead of pass-2 follow-ups.

### src/surface/cli/owner-validation.ts
- `module header`: --owner format validation (B2 v1.12.6).
- `module header`: with id ∈ `[A-Za-z0-9_-]+`. Pre-v1.12.6 any string was accepted, leaving the documented contract unenforced.
- `module header`: to reject + exit. Strict mode will become the default once A5 v2 lands (see `TODOS.md` A3 follow-ups for the migration path).

### src/base/rank/physics.ts
- `queryGravity`: F1: Query gravity (retrieval-time, virtual — does not update position).
- `attractionForce`: F2: Inter-memory attraction force vector (consolidation-time).
- `repulsionForce`: F3: Conflict repulsion force vector (consolidation-time).
- `dragForce`: F4: Drag force vector (consolidation-time).

### src/domain/objects/policies.ts
- `module header`: E2 policy first-class object (docs/plans/2026-05-30-e2-policy-object.md).
- `loadActivePolicies`: Date-only `asOfDate` (e.g. "2026-05-30", no time component) resolves to the END

### src/domain/predictions/planning-fallacy.ts
- `module section`: J3.2 — auto-injection of reference-class baserate on recall
- `PlanningFallacyHint`: J3.2 surface delivered on `RecallResult.planningFallacyHint` when an
- `PlanningFallacyHint`: Plan: docs/plans/2026-05-26-j32-auto-injection.md.
- `PlanningFallacyOutput`: v1.13.4 / J3.2 follow-up — richer return type for
- `computePlanningFallacyOutput`: J3.2 orchestrator.
- `computePlanningFallacyOutput`: Returns `{ watching: ... }` on (v1.13.4 NEW — was silent null pre-1.13.4):
- `computePlanningFallacyOutput`: Latency budget (plan §Latency): ~50us regex-only on miss; ~750-850us on full match+resolve+baserate path. Well under 50ms target.
- `computePlanningFallacyOutput`: Telemetry: forward-claim detected, ≥2 classes tied at best overlap. v1.13.4: now ALSO returns a watching variant so the caller surface can render a "watching but no baserate (tiebreak)" line. Audit emission unchanged (the audit channel is the telemetry-grade source of truth).
- `computePlanningFallacyOutput`: Telemetry: forward-claim detected, no class scored ≥ 1. This is the channel that drives the embedding-fallback decision for J3.3 — high volume here = regex+token-overlap is missing legitimate forward-claims that have NO obvious class signal. v1.13.4: now ALSO returns a watching variant so the caller surface can render a "watching but no baserate (no class match)" line.

### src/store/predictions.ts
- `module header`: E2 prediction first-class object (v0.31 / docs/plans/2026-05-26-e2-prediction-object.md).
- `module header`: J3 (reference-class / planning-fallacy detector) reads from `listPredictionsByClass` to compute per-class base rates from (estimate_value, actual_value) at query time. J3 is a follow-up episode; this module ships the data layer.
- `savePrediction`: the predictions table is the canonical structured store used by J3.
- `closePrediction`: J3 computes accuracy (clean vs regressed) from (estimateValue, actualValue) at query time.
- `section header`: v0.31 / J3 — reference-class / planning-fallacy detector
- `computePredictionBaserate`: Used by J3 reference-class / planning-fallacy detector.
- `computePredictionBaserate.emitAudit`: v0.32 / J3.2 — when false, skip the predict_baserate audit emit. The J3.2 orchestrator (computePlanningFallacyOutput, below) calls this with emitAudit=false and emits its own `recall_autodebias_hint` audit row instead, so the predict_baserate channel stays scoped to deliberate CLI / HTTP / MCP predict-baserate calls and does NOT pollute on every recall containing a forward-claim phrase. Default true preserves the v1.13.0 J3 audit semantics for the 3 direct callers (handlePredict baserate, /v1/predictions/stats route, hippo_predict_baserate MCP handler) — none of them pass this argument.
- `computePredictionBaserate`: Skipped when emitAudit=false (J3.2 orchestrator path; its own recall_autodebias_hint audit fires only when nClosed > 0 anyway, so no signal is lost).

### src/domain/objects/processes.ts
- `module header`: E2 process first-class object (docs/plans/2026-05-29-e2-process-object.md).

### src/domain/objects/project-briefs.ts
- `module header`: E2 project_brief first-class object (docs/plans/2026-05-30-e2-project-brief-object.md).
- `loadActiveBriefForRepo`: if an operator created more than one (the DB does not prevent it, consistent with every other E2 object), the MOST-RECENT active row wins.

### src/host/project-identity.ts
- `module header`: Project identity resolution for memory scope isolation (ROADMAP.md Part I [Committed] "Memory scope isolation"; plan docs/plans/2026-07-01-memory-scope-isolation.md S1).
- `findHippoStoreDir`: Design notes: https://github.com/kitfunso/hippo-memory/blob/dca614abdcdf2b515f7d8aa4b2daf19518314297/docs/plans/2026-09-05-ancestor-walk-up-store-discovery.md
- `resolveProjectIdentity`: the origin a write stamps is its project name, or '' (user-global) outside a project. NULL means no known project: a legacy row with no evidence, or a write to a shared store that named none (a typed rule names its repository there, see `sharedStore`); ambient context treats it as deny (see plan docs/plans/2026-07-01-memory-scope-isolation.md "Origin model").
- `fallbackOrigin` (src/host/host.ts): the origin for a write that names none. A store whose `config.json` sets `"sharedStore": true` gets NULL, because its folder is no caller's project; any other store gets its folder's project. Capture names the repository of a typed rule on a shared store before this fallback (`captureDedup`, src/surface/capture/command.ts).

### src/base/rank/prompt-recall.ts
- `module header`: Z1: recall gated on the hook prompt, not the five newest memories (pure, no I/O). See docs/plans/2026-09-26-z1-prompt-recall.md.

### src/surface/server/rate-limit.ts
- `module header`: Bounds api-key-id enumeration (the v0.40 follow-up noted in auth.ts)

### src/store/raw-archive.ts
- `moveRowToArchive`: GDPR Path A (v0.39): raw_archive stores ONLY metadata, not the original memory content.
- `auditArchive`: A5 audit: emit archive_raw event inside the SAVEPOINT so the audit row is committed atomically with the row deletion.
- `archiveRawMemory`: v0.30 / E2 — DAG live-coupling: archive of a child under a level-2 summary marks parent dirty. Inside the SAVEPOINT so the dirty-mark commits atomically with the archive. row.dag_parent_id was fetched via SELECT * at L28 (schema v28 includes it).
- `archiveRawMemory`: afterArchive hook (v0.39 commit 3): connector-level idempotency markers (e.g. slack_event_log) must commit atomically with the archive itself.

### src/api/recall/anchoring.ts
- `module header`: J1 anchoring detector (recall-recurrence) — pure module. Implements two detection rules from ROADMAP-RESEARCH.md L546: R1 query_repeat ... R2 memory_dominance ...
- `module header`: Per the plan v3 architectural decision: each pipeline (api.recall via HTTP, cmdRecall, MCP hippo_recall) owns its OWN ring buffer Map keyed by (tenant, session).
- `module header`: Plan: docs/plans/2026-05-26-j1-anchoring-detector.md. Composes with J3.2: AnchoringHint + PlanningFallacyHint are independent signals; both can fire on the same recall.
- `RecallHistoryEntry` / `DetectAnchoringOpts` / `detectAnchoring`: rule labels R1 (query_repeat) and R2 (memory_dominance) renamed to their reason strings in comments.
- `hashQueryText`: Token sort + dedup means semantically-equivalent queries with reordered words collide intentionally (the roadmap's "semantically-distinct" v1 uses textual normalization; embedding-based distinctness is J1-v2).

### src/base/scope/recall-scope.ts
- `module header`: v1.25.0 — recall-side scope predicates, extracted from api.ts into a leaf module so shared.ts (which api.ts imports) can apply the same default-deny rule to searchBothHybrid's internal candidate loads without an import cycle. Mirrors the v39 `project-identity.ts` precedent.
- `isPrivateScope`: v1.2.1: source-agnostic private-scope detector.
- `passesScopeFilterForRecall`: @internal v1.7.2 — exported for test parity with `RECALL_DEFAULT_DENY_SCOPES` (single-source-of-truth verification).
- `passesCliRecallScopeFilter`: v1.25.0; the CLI `--scope` variant of the recall filter (JS half of the SQL 'default-deny-or-exact' mode in listSearchRows).
- `assertScopeRequestAllowed`: Authorize an explicitly requested scope before any read honours it (ROADMAP Part VIII EI2: member scope grants).
- `PERSONAL_SCOPE_PREFIX`: E10 (2026-10-06), personal memories. A personal row has the scope `personal:private:<owner>`, and the server stamps it when a write sends `personal: true`. The owner comes only from `actor.owner`, the person behind a sign-in or a key they minted, never from the subject, because subjects such as `localhost:cli` or `api_key:<id>` are not people. A caller with no owner can neither write nor read personal rows, and a client-sent `personal:` scope is a 400. `canReadScope` decides a personal scope before role and grants, so an admin key cannot read another person's personal rows, and a grant or a sign-in provider's scope list naming one opens nothing. A by-id write on someone else's personal row answers 404, as a missing id does. Reject and conflict-resolve sweeps skip other people's personal rows, and rejecting a personal row by id is a 400, so no tenant-wide tombstone is made from personal text. Reject by value still writes a tenant-wide tombstone, since tombstones are tenant policy. Rate limits sit beside this: each person gets a bucket keyed on the tenant and `ownerOrSubject`, each client address keeps its own bucket plus a scrypt bucket that only a key check about to run scrypt draws from (an IPv6 address shares its /48's), so junk and a key whose secret this process has already proved never drain it, and every 429 carries `Retry-After`. Two more bounds sit on that scrypt work (`src/surface/server/key-check-bounds.ts`): one address starts five derivations for one key id and then one more every 12 seconds, and two derivations run at once on the thread pool with eight waiting, past which a key check answers 429 without deriving. A key's row is read from the store on every request, so a revoke, expiry, role or scope change by any process applies on the next one; only "this secret matched this stored hash" is remembered. The buckets live in memory and reset on restart.

### src/store/recall-trace.ts
- `module header`: LC1 — retrieval-trace persistence (docs/plans/2026-08-02-lc1-recall-trace-persistence.md).
- `writeRecallTraceAtRoot`: NOT used by api.recall, which must reuse the caller's open handle (v1.11.5 no-side-effects contract).

### src/surface/cli/refine-llm.ts
- `RefineOptions.tenantId`: L9: tenant scope.
- `refineStore`: L9: when opts.tenantId is provided, scope the top-level scan to this tenant's consolidated entries.
- `refineStore`: L9: parent lookup scoped by opts.tenantId when provided.

### src/domain/trust/reject-flow.ts
- `forgetSummariesAbove`: every forget path (forget, dormant forget, reject and its sweep, a conflict resolve that forgets or rejects the loser) removes the generated summaries and profiles above the row, and the store's delete itself (`unlinkChildrenInTx` in src/store/sqlite/entries/summary-dirty.ts) frees what was under them; pinned or person-edited ones stay. Faded or superseded rows change nothing.
- `module header`: AT1 rejected-value tombstone — shared reject/unreject/list flow. docs/plans/2026-08-15-at1-rejected-value-tombstone.md (T2, plan §4).
- `RejectFlowResult.content`: The rejected content, for the CLI's at-reject-time echo (plan §2: the tombstone itself stores no content — this is the only place it's seen again after this call returns).

### src/store/rejection.ts
- `module header`: AT1 rejected-value tombstone — core invariant. docs/plans/2026-08-15-at1-rejected-value-tombstone.md
- `insertRejectedValue`: used by the T2 `reject` verb, `resolveConflict`'s `rejectLoserValue` path and a reject in the review queue (`markRejectedText` in src/store/sqlite/connectors/quarantine.ts), which does not run the `rejectValue` sweep: the sweep would delete a note of the person that holds the same text.
- `refuseRejectedText`: an approve makes a stored row readable again with no content write, so the write guard never sees it; this check does.
- `deleteRejectedValue`: Delete a tombstone by tenant + exact digest — the T2 `unreject` verb, the only v1 escape hatch (plan §4).
- `listRejectedValues`: List tombstones for a tenant, newest first — the T2 `rejections` verb.

### src/infra/rerankers/endpoint.ts
- `JEV_MODEL`: Pinned, not `jev-latest`: every number in docs/evals/2026-09-19-jev-reranker.md was measured on this version, and the alias moves whenever the vendor ships a release.

### src/domain/rerankers/hosted.ts
- `JEV_DEFAULT_TOP_K`: The pool size every number in docs/evals/2026-09-19-jev-reranker.md was measured at.

### src/infra/rerankers/jev.ts
- `jevReranker`: Cost, env vars, evidence and limits: docs/evals/2026-09-19-jev-reranker.md.

### src/infra/rerankers/llm.ts
- `module header`: Skeleton only — see docs/plans/2026-05-10-f6-reranker-hardening.md Task 8. Full characterisation deferred to a follow-on plan.

### src/base/ports/reranker.ts
- `RerankerFn`: Determinism is required for paired A/B and for the workload-validity gate in docs/evals/2026-05-10-f6-reranker-prereg.md.

### src/domain/search/rrf.ts
- `module header`: the value already in use across hippo's `hybridSearch` since v1.0.
- `module header`: Generic over the candidate id type so this helper can be shared by `src/search.ts::hybridSearch` (T = number, idx into MemoryEntry[]) and the LongMemEval F9 hybrid retrieve benchmark (T = string, session_id).

### src/base/util/secret-detect.ts
- `module header`: Secret detection for memory content (v39 memory scope isolation, S4; docs/plans/2026-07-01-memory-scope-isolation.md).
- `module header`: This is deliberately a thin slice of the A4 lifecycle-compliance item (no PII detection).

### src/surface/server/auth.ts
- `checkAuth` (src/surface/server/auth.ts): A request with no key is refused 401, from loopback too. 3.0 removed `HIPPO_ALLOW_KEYLESS_LOCAL`, which let a loopback caller with no proxy header in as a member: a port forwarder sends no such header, so the header list could never prove a caller local. The CLI now sends the key `serve()` writes to `server.key`. The 401 says where that key is only for a caller that passes `isLocalCaller`; a proxied caller or a browser page gets the plain `auth required`. `GET /health` uses the same `isLocalCaller` test for its version and pid, so a rebound Host or a cross-site page reads liveness only.
- `sanitiseResolved`, `buildContextWithAuth`: 'admin', 'member' and 'viewer' stay, and any other resolver role, or none, reads as a viewer through `roleOrViewer`, so it fails closed. `buildContextWithAuth` notes the caller's role once, so a /v1, add-on or MCP request line all carry `role=`.

### src/surface/server/boot.ts
- `handleRequest`: v1.6.4: pre-decode raw-URL slash check.
- `assertNoLiveServer`: H3: refuse to start if a live hippo server already serves this hippoRoot.
- `serve`: Every route but the public ones checks the auth middleware (buildContextWithAuth / requireAuth) on every bind, so 3.0 dropped the `HIPPO_REQUIRE_AUTH=1` bind gate; a non-loopback bind still needs TLS or a cleartext allowance
- `serve.stop`: an unconditional unlink here would orphan it. (v0.37.0 server-hardening.)

### src/surface/server/rate-limits.ts
- `bootRateLimiter`: E3: per-IP rate limiter for /v1/* and /mcp*.

### src/surface/server/failure-replies.ts
- `replyWithFailure`: M3: readBody hit the 1 MB cap mid-stream, so drop the socket rather than drain unbounded bytes.

### src/surface/server/client-ip.ts
- `enforceRateLimit`: E3: per-IP rate limit on /v1/* and /mcp* to bound api-key-id enumeration.

### src/surface/server/mcp-http.ts
- `section header`: ── MCP-over-HTTP/SSE transport (Task 11) ──
- `handleMcpPost`: v1.12.0: McpContext.actor stays string; extract subject at the boundary.
- `handleMcpStream`: v0.39 SSE hardening:

### src/surface/server/route-table.ts
- `dispatchPublicJson`: E4 (2026-10-06): the `publicJson` seam sits beside the add-on route seam (`dispatchAddonRoute`) so hippo-enterprise can serve its connect info with no key; it is a dispatcher, not an inline `if (method === ...)` line, so the bearer-lockdown parser still counts every route, and it has no add-on collision check because add-ons are POST only (E4 plan review r1, finding 5).
- `assertLevel`: each /v1 row declares viewer, editor, admin or `reviewer`; a `reviewer` row (the review queue's list, approve, reject and edit) takes an admin, or a member whose `reviewScopes` is not empty (`mayReview`), and `reviewerReaches` then limits each item. A viewer on an editor row gets 403 with `VIEWER_REFUSAL`, and an add-on route with no `level` takes editor. A new by-id write surface must take the editor level, since `scopeReaderOf` reads a viewer as a member.

### src/surface/server/routes/admin.ts
- `handleCreateAuthKey`: POST /v1/auth/keys — mint a new API key. Plaintext lands in the response body (Task 8)
- `handleCreateAuthKey`: v1.12.3: optional body.role mirrors the --role CLI flag.
- `handleListQuarantine`: GET /v1/quarantine?status=&limit=&cursor=&full=1: CD5 review queue. An admin sees all of it; a reviewer sees the rows of its `reviewScopes`.
- `handleEditQuarantine`: POST /v1/quarantine/:id/edit {content}: CD4 edit, for an admin or a reviewer of the scope; the text runs the write screen again, the successor lists the held row in `parents` and keeps its lead-in and trust tags, and one transaction supersedes the held row and approves the record.
- `handleMergeQuarantine`: POST /v1/quarantine/:id/merge {into, content}: one successor supersedes the held row and `into` and lists only the held row in `parents`, so sleep does not cut the text of `into` from it.

### src/surface/server/routes/customer-notes.ts
- `section header`: ── E2 customer_note routes ──

### src/surface/server/routes/decisions.ts
- `section header`: ── decisions (E2 first-class object) ──
- `handleCreateDecision`: DoS caps: text 4096, context 4096 (v1.11.4 pattern).

### src/surface/server/routes/incidents.ts
- `section header`: ── incidents (E2 first-class object) ──
- `handleCreateIncident`: DoS caps: text 4096, context 4096, resolutionText 4096 (v1.11.4 pattern).

### src/surface/server/routes/memories.ts
- `handleApplyOutcome`: v1.11.5: DoS cap on ids.length.
- `handleRunSleep`: v1.12.0 A5 v2 sub-1: admin-role gate. Forward-defensive; exists today under loopback-only enforcement
- `handleRunSleep`: v1.12.0: sleepCtx already built above for the admin-role gate; reuse.

### src/surface/server/routes/policies.ts
- `section header`: ── policies (E2 first-class object, bi-temporal-first) ──

### src/surface/server/routes/predictions.ts
- `section header`: ── E2 prediction first-class object (v0.31) ── docs/plans/2026-05-26-e2-prediction-object.md
- `handleCreatePrediction`: DoS caps on claim (4096 chars) + closureNote (2048 chars) per v1.11.4 pattern.
- `handlePredictionStats`: J3 reference-class / planning-fallacy detector (v0.31).

### src/surface/server/routes/processes.ts
- `section header`: ── processes (E2 first-class object) ──

### src/surface/server/routes/project-briefs.ts
- `section header`: ── E2 project_brief routes ──

### src/surface/server/routes/recall.ts
- `parseFreshTail`: v1.6.2: surface the v1.5.0/v1.5.2 RecallOpts additions to HTTP callers.
- `parseSessionId`: v1.7.4: session_id for the dlPFC goal-stack boost.
- `parseRecallQuery`: A7 recall-trace: opt-in explain flag.
- `snapshotSessionRing`: v0.33 / J1 — HTTP per-pipeline anchoring detector.
- `handleRecallMemories`: v0.33 / J1 — append AFTER recall completes (snapshot was taken before recall() ran).
- `handleDrillRecall`: v0.30 / E5: depth query param walks N levels (default 1, hard cap 10).
- `handleDrillRecall`: L4 fold: reject out-of-range explicitly (no silent clamp).
- `handleDrillRecall`: v1.6.4: leaf id maps to 422 (caller-actionable).
- `handleGetContext`: v1.11.5: DoS cap on q-param length.

### src/surface/server/routes/skills.ts
- `section header`: ── skills (E2 first-class object, executable/exportable) ──

### src/surface/server/types.ts
- `ServerHandle.server`: Introspection-only (v1.26.2): the underlying node:http Server, exposed so tests can assert keep-alive/headers timeout hardening without reaching into serve()'s closure.

### src/surface/server/validation.ts
- `parseLimitParam`: Parse a `?limit=` query param for the E2 list routes. Defaults to 100; requires a positive INTEGER <= 1000. Number.isInteger rejects fractional values like "1.5" that Number.isFinite would pass but SQLite `LIMIT ?` rejects with a datatype mismatch (a 500).
- `validateIdSegment`: v1.6.4: charset + length validation for `:id` route captures.

### src/domain/sharing/search-both.ts
- `HybridSearchOptions.summaryDeboost`: v0.30 / E4 — propagated to underlying hybridSearch calls.
- `HybridSearchOptions.summaryFreshness`: v0.30 / E4 — propagated.
- `HybridSearchOptions.recallScope`: v1.25.0 — recall-mode scope filter, consumed by `searchBothHybrid` only.
- `searchBothHybrid`: v1.25.0 recall mode: push the scope predicate into SQL exactly like api.recall (loadRecallSearchEntries)
- `rankBothStores`: T2 note: PLAIN stable score sort on purpose -- local/global inputs are each deterministically ordered, so stability holds and an exact tie keeps the LOCAL result ahead of the global one.

### src/domain/sharing/share.ts
- `shareMemory`: v39 S4 producer veto: secrets never go to the global store, not even with --force.
- `shareMemory`: CD5: a quarantined row is unreviewed input, not a lesson; sharing it would spread poison globally.
- `listPeers`: `tenantId` is required, and `ALL_TENANTS` asks for the whole host. It was optional from v1.12.10 (D4) until then.
- `isAutoShareCandidate`: CD5: shareMemory refuses quarantined rows; filtering here keeps sleep from aborting on one.
- `isAutoShareCandidate`: v39 S4 producer veto: secret rows never auto-share, regardless of transfer score. ... Checked LAST (v1.25.0) so the stats counter only counts rows the veto actually withheld
- `shareCandidates`: AT1 containment (docs/plans/2026-08-15-at1-rejected-value-tombstone.md plan §3 — sync/promote/share copy paths must not let ONE rejected candidate kill the batch)
- `shareCandidates`: writeEntry's own catch already writes the reject_refusal audit before rethrowing (plan §3) — do not double-audit here, just count and continue.
- `autoShare`: `options.tenantId` is required, and `ALL_TENANTS` asks for the whole host.
- `autoShare`: The only caller that passes `ALL_TENANTS` is sleep (`src/api/sleep/sleep-run.ts`), because `sleep` is host-wide by intent.
- `autoShare`: v1.25.0: `options.stats` is an opt-in out-param.
- `autoShare`: AT1: `stats.rejectedSkipped` (optional) is incremented once per candidate refused by the GLOBAL store's rejection tombstone
- `autoShare`: L9: host-wide read. The global store IS the union across all tenants; per-tenant filtering on the global root would defeat the purpose.

### src/domain/sharing/global-sync.ts
- `syncGlobalToLocal`: L9: host-wide read. syncGlobalToLocal copies the global union into a tenant-scoped local store

### src/domain/objects/skills.ts
- `skills.ts` (module header): E2 skill first-class object (docs/plans/2026-05-30-e2-skill-object.md).

### src/store/audit-event.ts
- `auditRejectionRefusal`: Refusal audit for the AT1 rejection guard (plan §3).

### src/store/candidates.ts
- `listAmbientCandidates`: One connection; `recall` piggybacks the Z1 FTS query on it too.

### src/store/delete-and-batch.ts
- `deleteEntryCore`: AT1 (plan §4, round-2 fix, designed from source): db-scoped delete core. `deleteEntry` used to open+close its OWN connection, which meant it could never compose inside a caller's transaction (unlike writeEntry/ writeEntryDbOnly, which already split this way). Split identically: row- meta SELECT, `DELETE FROM memories`, FTS delete, `forget` audit, DAG dirty-mark. NO filesystem I/O — the caller's own transaction may still be rolled back, and mirror writes must only happen post-commit.
- `deleteEntryCore`: `opts.suppressForgetAudit` (default false, off): two AT1 callers set this so a removed non-raw row does NOT ALSO emit a `forget` row, because each already writes its own aggregate audit trail — `src/domain/trust/reject-flow.ts`'s `rejectValue` (single `reject_value` row covering every same-digest row removed) and `resolveConflict` (`conflict_resolve` row per resolution). Default keeps `deleteEntry` byte-identical to its pre-split behavior.
- `deleteEntryCore`: v0.30 / E2 — DAG live-coupling: forget of a child under a level-2 summary marks parent dirty. Non-atomic with the DELETE (no SAVEPOINT wrapper here, same as pre-split deleteEntry); markSummaryDirtyInTx is idempotent so any future child mutation re-marks parent if this fails. Acceptable degradation, mirrors the pre-split audit best-effort posture.
- `batchWriteAndDelete`: v0.30 / E2 — DAG live-coupling: BEFORE deletes, snapshot dag_parent_id for every doomed row so we can mark parents dirty post-COMMIT. Done inside the same BEGIN so the SELECT sees pre-delete state.
- `applyBatchWrites`: AT1 (plan §3, corrected): bypass the rejection guard here. Consolidation merges are DETERMINISTIC CONCATENATION (mergeContents, consolidate.ts:736-751) of already-guarded leaf facts, not an LLM paraphrase — refusing mid-batch would abort the whole consolidation transaction. The bypass is safe because consolidate.ts's merge pass now checks the merged content's rejection digest against the tenant's tombstones BEFORE ever pushing a merge into pendingWrites, skipping that merge entirely on a hit, AND because the point-probe immediately above closes the race window between that producer check and this COMMIT. The guard itself still belongs on leaf inserts, which write through writeEntry / writeEntryDbOnly and stay guarded (bypassRejectionGuard defaults false).

### src/store/entry-reads.ts
- `readEntriesInIdOrder`: Used by DAG-aware recall (docs/plans/2026-05-05-dag-recall.md Task 1.5) to fetch parent summaries for a set of overflowed leaves.
- `readEntriesInIdOrder`: T2: no ORDER BY meant row order followed SQLite's IN(...) scan order (undefined w.r.t. the caller's `ids` order). created ASC, id ASC makes it deterministic.
- `listFreshRawMemories`: Deprecation note (v1.6.5); the **tenant-wide call shape** (omitting `sessionId`) is rarely the right shape for "what did I just see in this conversation". `api.recall` enforces session scoping when `HIPPO_REQUIRE_SESSION_SCOPED_FRESH_TAIL=1` is set, throwing `RecallContractError` instead. Tenant-wide remains the back-compat default but is discouraged for new callers. Passing `sessionId` is fully supported and recommended; this function is NOT deprecated as a whole.
- `loadChildrenOf`: Used by `drillDown` (Task 3).

### src/store/entry-row.ts
- `upsertEntryRow`: `bypassRejectionGuard` (AT1, plan §3): ONLY `batchWriteAndDelete`'s call site passes `true`. Consolidation merges are DETERMINISTIC CONCATENATION (mergeContents, consolidate.ts:736-751), not LLM paraphrase — the bypass is safe because the producer (consolidate.ts's merge pass) now checks the merged content's rejection digest against the tenant's tombstones BEFORE ever assembling a batch to write, and skips the merge entirely on a hit. Every other caller (writeEntryDbOnly, bootstrapLegacyStore) leaves this false and the guard runs live.
- `writeEntry` (stray doc above stampOriginProject): The HTTP server (A1) and api.* layer pass the resolved actor (`api_key:<key_id>` / `localhost:cli`) so audit events land with one row per write, no double-emit.
- `writeEntry` (stray doc above stampOriginProject): Used by E1.3+ connectors to stamp idempotency rows atomically with the memory write.

### src/store/entry-writes.ts
- `writeEntryOn`: AT1 (plan §3): writeEntryDbOnly's own SAVEPOINT has already unwound by the time this catch runs, so the refusal audit lands post-rollback in a fresh implicit transaction; then rethrow so the caller sees the refusal.
- `writeEntryDbOnly`: v0.30 / E2 — DAG live-coupling: child write under a level-2 summary marks the parent dirty for E3 sleep-cycle rebuild. Early-exit on null dag_parent_id (vast majority of writes); cost is one null check on the hot path.

### src/store/handoffs.ts
- `HANDOFF_COLUMNS`: W1: the nine-column SELECT was cloned four times (plan rule 8); one definition so a sixth caller can't drift from the other five.
- `saveSessionHandoff`: v1.2: scope is wired through. Read-side default-deny in api.recall + cmdRecall continuity excludes slack:private:* and 'unknown:legacy'.
- `writeSessionEndHandoff`: Auto-write a handoff at session-end (DF1 T3) from the session's active snapshot, else from `derived`, its transcript state. A folder with no store of its own gets no handoff.

### src/store/index-and-stats.ts
- `saveIndex`: LC1 F1(c) structural fix: `last_retrieval_ids` and `last_trace_id` must land atomically - callers (contextGet, cmdRecall) fold a freshly-written trace id into `index.last_trace_id` before calling this, relying on BOTH meta keys committing together. Wrapped in BEGIN/COMMIT so a crash or a mid-write failure can never advance one key without the other. index.json is left untouched; no hippo path writes it.

### src/store/mirrors.ts
- `sameSharedText` (`src/base/memory/markdown.ts`): a memory file is rewritten only when a field a teammate shares changed. `last_retrieved`, `retrieval_count`, `strength`, `half_life_days`, the three `outcome_*` fields and `conflicts_with` belong to one store: its own recalls, outcomes, sleeps and conflict table set them, and a rewrite for them alone stopped the next `git pull` of a team that keeps `.hippo` in git. The only code that reads the files back is `bootstrapLegacyStore` (an empty store) and `importNewFiles` (`hippo init`, only the files that git tracks: releases up to 1.30.0 left files behind for memories they removed; the start of a Claude Code chat reads only those of them that are also the same as on `origin/HEAD`). What an empty store loses: it gets those fields as they stood at the file's last write, so a memory in daily use for a year since then starts at strength 0.5 at the 365-day half-life and shows `aged` when it is not pinned or verified, and its outcome marks since then are gone. Sleep retires a memory only below strength 0.05, about 4.3 half-lives after that last use. The conflict links come back at the store's first sleep, from its own conflict table. `dag_parent_id` counts as shared on purpose: a rebuild has no other source for it, so a sleep that builds a summary with a model still rewrites the files of its members.
- Outcome mirror writes stay synchronous on the write worker (`writeEntryMirrors` after the commit in `src/store/sqlite/entries/entry-writes.ts`, `applyOutcome: 'write'` in `src/store/sqlite/runtime/worker-ops.ts:57`): an async mirror write could land after a `forget` purged that row's mirror and bring the forgotten file back.
- `listEntryMirrorPaths`: AT1 mirror-purge honesty fix (docs/plans/2026-08-15-at1-rejected-value-tombstone.md): the candidate markdown mirror paths still on disk for `id`, computed the same way `removeEntryMirrors` walks them (one per layer: buffer/episodic/ semantic), filtered to the ones that still `fs.existsSync`. Used to report an EXPLICIT path when a best-effort purge fails and no reaper exists to retry it; plain `removeEntryMirrors` returns void, giving no way to name which file is stuck.
- `writeStatsMirror` on a recall: every recall counter update still rewrites `stats.json`. Measured 2026-10-09 on Windows, a 5,000-row store with 50 sleep runs, 2,000 updates, median of three runs: one `updateStatsOn` call took 338 microseconds with the file write and 75 with it stubbed, so the write is about 263 microseconds, 78% of the call. That is 4% of one `bumpRecallStats` (7.0 ms, most of it opening the store) and under 1% of a recall (24 ms through `api.recall` before the counter update). The line for dropping the write was 5% of a recall. Three tests pin the file after a recall counter update: `store-port-sqlite`, `recall-branch-rows` and `context-store-path-parity`.

### src/store/open.ts
- `importLegacyEntries`: AT1 (plan §3, round-3 redesign): run the guard LIVE per row rather than bypassing it. bootstrapLegacyStore is exactly the channel through which a stale/never-purged markdown mirror could resurrect a rejected value; a skip-and-count here closes that structurally, independent of mirror state. The refusal audit is written INLINE inside this still-open loop transaction (plain audit() — nothing is rolled back on a per-row skip, so the post-rollback auditRejectionRefusal helper is the wrong tool here).
- `importLegacyIndexAndStats`: LC1: legacy index.json predates last_trace_id, so this is '' for every pre-v40 store — harmless, matches the ensureMetaDefaults default.

### src/store/rows.ts
- `HippoIndex.last_trace_id`: LC1 (docs/plans/2026-08-02-lc1-recall-trace-persistence.md): id of the most recent recall_traces row written by contextGet/cmdRecall, mirrored from the `last_trace_id` meta key exactly like last_retrieval_ids. null when no trace has been written yet (fresh store, pre-v40 flow, or api.recall-only usage - api.recall never sets this).
- `MemoryRow.summary_dirty`: v0.30 / E1 of DAG live-coupling (schema v28). Symmetric with v25 DAG cache: included in MEMORY_SELECT_COLUMNS so every read path populates these alongside descendant_count / earliest_at / latest_at.
- `MEMORY_SEARCH_COLUMNS`: F1 (v1.7.0): qualified-and-aliased columns for the FTS join in listSearchRows. Every column is `m.<col> AS <col>` so rowToEntry's unqualified field reads keep working unchanged. It carries no score: bm25(memories_fts) only orders the rows (3.0). Only used inside the FTS path; non-FTS paths keep MEMORY_SELECT_COLUMNS.
- `rowToEntry`: v0.30 / E1 of DAG live-coupling (schema v28). Symmetric with v25 cache.
- `parseLastTraceId`: Strict parse for the `last_trace_id` meta value (LC1 F1(d) structural fix).

### src/store/search-rows.ts
- `RecallScopeFilter`: v1.7.2; recall-mode scope filter shape, exported so callers (`loadRecallSearchEntries`) and tests can refer to it symbolically without `Parameters<typeof listSearchRows>[N]` indirection.
- `RecallScopeFilter`: 'default-deny' — exclude scopes in `RECALL_DEFAULT_DENY_SCOPES` (T2).
- `RecallScopeFilter`: 'default-deny-or-exact' (v1.25.0) — the default-admitted set PLUS rows whose scope equals `value`. This is the CLI `--scope` semantics: the flag predates the envelope column as a TAG-boost ranking hint (`scope:<v>` tags, HIPPO_SCOPE), so an explicit flag must UNLOCK the named envelope scope in addition to the normal set rather than narrow the result to it — narrowing would return zero rows for every tag-scoped workflow (envelope scope NULL). Strictly safer than the pre-v1.25.0 CLI behavior (no filter at all): other private scopes and quarantine buckets stay denied.
- `RecallScopeFilter`: @internal v1.7.2 — internal SQL-builder shape; not on the public API surface (not re-exported from `src/index.ts`). Subject to change.
- `listSearchRows`: no switch forces the LIKE-fallback path; nothing in the environment or the API can. A part-word query (`kapp` for `kappa`) misses FTS5's whole-word tokens and reaches the LIKE branch, which is how tests exercise it without poisoning the on-disk FTS state.
- `searchPredicates`: v1.12.6 — belt-and-suspenders against `kind='archived'` leaking into recall. `kind='archived'` is a transient sentinel inside `archiveRawMemory`'s SAVEPOINT (src/store/raw-archive.ts:56): UPDATE kind = 'archived' immediately followed by DELETE, both inside one savepoint that commits or rolls back atomically. SQLite atomicity guarantees no concurrent reader sees the intermediate state. This filter is defensive-only against: (a) future bugs that drop the SAVEPOINT, (b) future bugs that introduce kind='archived' as a persisted state, (c) external direct-SQL writes that bypass archiveRawMemory. tenantOnlyPredicate starts with " WHERE tenant_id = ?" when tenant is set; when unset, we have no WHERE yet, so the archived clause needs both AND and WHERE forms. The "tenant-only" path always has WHERE (from tenant or we synthesize one).
- `listLikeCandidates`: tests the newest `LIKE_WINDOW_ROWS` (2,000) admitted rows, never the whole store. The window is read newest first by `created` through `idx_memories_tenant_created` when a tenant is given and by rowid when none is, with tenant, archived, scope and superseded filters inside it so another tenant's rows cannot fill it. A store at or under the window returns exactly what the unbounded statement did. Measured at 10,000 rows, two terms, no match: 8.6 ms and every tenant row tested before, 1.5 ms and 2,000 rows after; an FTS5 hit on a common term costs 14 ms on the same store. The trigram index `memories_trigram` answers each term of 3 or more characters over the whole store; the window holds only for shorter terms.
- `listVectorCandidateEntries`: async so the scan in `topVectorMatches` (src/db/vector-match.ts) can hand the event loop back every 256 rows. One cursor stays open across those pauses: under WAL a reader blocks no writer, and the scan ranks one snapshot. A keyset read per chunk was measured and rejected, because the plan drives from `memories` and each chunk then sorts the whole tenant (10x slower at 250-row chunks). Measured at 10,000 vectors: longest block 35 ms before and 2 ms after at 384 dims, 90 ms and 4 ms at 1,536 dims, total time unchanged. Each row's bytes are copied into one reused Float32Array instead of a view per row. This was the first design: the scan now reads pages on the vector key, as the `VECTOR_SCAN_PAGE` note says.
- `listFtsCandidates`: orders by bm25(memories_fts) and returns no score column (3.0); every column is m.<col> AS <col> so rowToEntry sees the same shape as the other paths.
- `loadRecallSearchEntries`: Consumers: `api.recall` (v1.7.1+), `cmdRecall`/`cmdExplain` direct CLI paths and `searchBothHybrid` recall mode (v1.25.0).
- `loadRecallSearchEntries`: `tenantId` widened to optional in v1.25.0 for the searchBothHybrid recall mode (its `tenantId` option is optional); `listSearchRows` already treats undefined as "no tenant filter" for legacy callers.
- `loadRecallSearchEntriesFromDb`: Split out so callers with an already-open db (Z1 prompt-recall path) skip the initStore+open/close cycle per store per call.

### src/store/sessions.ts
- `SNAPSHOT_AMBIENT_MAX_AGE_MS`: Default freshness bound for AMBIENT active-task-snapshot reads (DF1, docs/plans/2026-08-23-df1-snapshot-lifecycle.md): 72h, chosen over 48h so a Friday-evening orphan still offers continuity on Monday morning.
- `readFreshActiveTaskSnapshot`: Bounded read for AMBIENT active-task-snapshot surfaces (UserPromptSubmit hook context, MCP recall block); the never-expires fix for DF1.
- `closeTaskSnapshotsForSession`: Close the `active` task snapshot(s) owned by `sessionId`, for the T3 session-end death path (DF1, docs/plans/2026-08-23-df1-snapshot-lifecycle.md).
- `appendSessionEvent`: v1.2: scope is wired through. Default-deny in api.recall + cmdRecall continuity reads applies to slack:private:* and 'unknown:legacy' rows.

### src/store/summaries.ts
- `summaries.ts` (dirty-flag banner): v0.30 / E1 of DAG live-coupling — dirty-flag helpers for the existing DAG layer's level-2 summaries. Used by E2 (child-write propagation in invalidation.ts / writeEntry / forgetMemory / archiveRawMemory) to mark a summary dirty when one of its children changes, and by E3's sleep-cycle rebuildDirtySummaries phase to enumerate candidates without scanning every memory row.
- `loadDirtySummaries`: Sorted by latest_at DESC (NULLS LAST) so E3's rebuild cap (HIPPO_DAG_REBUILD_CAP, default 20) takes the most-recently-changed summaries first.
- `markSummaryDirtyInTx` (now in `src/store/sqlite/entries/summary-dirty.ts`): called from invalidation, writeEntry, forgetMemory and archiveRawMemory whenever a child is invalidated, superseded, forgotten or archived; it runs in the caller's transaction.
- `markSummaryDirtyInTx`: quietly no-ops if the target row does not exist or is not a level-2 or level-3 summary.
- `markSummaryDirtyInTx`: RETURNING dag_level reads the actual level in the same round trip; the audit row carries `source: E2`.
- `summaries.ts` (rebuild banner): v0.30 / E3 of DAG live-coupling — sleep-cycle rebuild surface.
- `loadAllL2Summaries`: v0.30 / E5; host-wide loader for L2 topic summaries without an L3 parent. Mirrors listDirtySummaries pattern (E3).
- `listDirtySummaries`: v0.30 / E3; host-wide variant of loadDirtySummaries.
- `listChildrenOfSummary`: v0.30 / E3; load live children of a DAG summary.
- `RebuildPatch`: v0.30 / E3 — patch applied by applyRebuildResult.
- `applyRebuildResult`: v0.30 / E3 — apply a rebuild result to a dirty summary.
- `REBUILD_CONTENT_SQL` / `REBUILD_METADATA_SQL`: v0.30 / E5: widened dag_level=2 -> IN (2, 3) on both branches.
- `applyRebuildInSavepoint`: Return-value semantics (v0.30/T4 split): `changed` reflects whether THIS call's UPDATE (content or metadata-only) affected a row — NOT whether patch.content specifically landed. On a refusal, metadata still applies, so changed=true even though content did not change. This preserves the pre-T4 no-infinite-retry choice: the caller (dag.ts rebuildDirtySummaries) treats changed=false as "race lost, silently retry next cycle" — returning false on a refusal would retry the same doomed LLM rebuild forever, so changed=true settles this cycle (dirty cleared) regardless of refusal. `refused` is the T4 addition: true only when a tombstone hit AND the metadata UPDATE landed (changed=true) — a refusal that loses the race to a concurrent writer reports refused=false too, since nothing from this call took effect. Before T4, a refusal also counted toward the caller's `rebuilt` stat because `changed` alone could not distinguish it; the caller now increments `refused` instead of `rebuilt` when this is true, so the stat reflects what happened without changing dirty-clearing or retry behavior.
- `syncRebuiltSummary`: v0.30 / E5: read actual level from the summary in scope (NOT hardcoded 2). L2 -> 2, L3 -> 3.
- `clearSummaryDirtyAfterBuild`: v0.30 / E3 — clear summary_dirty on a freshly-built summary. Called by buildDag immediately after the child-link loop finishes. Without this, each member's writeEntry call fires markSummaryDirtyInTx on the just- created parent (E2 hook at store.ts:1214), and the same sleep cycle's E3 rebuild phase would re-rebuild every new summary (2x LLM cost). Idempotent: no-op + no audit if summary isn't dirty. Audit source='buildDag-clean' distinguishes from E3-rebuild source.
- `clearSummaryDirtyAfterBuild`: v0.30 / E5: widened dag_level=2 -> IN (2, 3). RETURNING dag_level reads actual level so audit metadata stays accurate without an extra SELECT.
- `clearSummaryDirtyAfterBuild`: v0.30 / E5: source param distinguishes buildDag-clean (L2) from buildEntityProfiles-clean (L3) and any future build path.

### src/store/token-ledger.ts
- `token-ledger.ts` (module header): Token ledger (ROADMAP Part IX, TE0): what memory text hippo hands agents, and how many tokens it costs.
- `token-ledger.ts` (module header): It also backs TE2, inject only on change: the per-prompt hook compares the hash of the block it is about to send with the last block it sent in the same session and records a `skip` instead of sending it again.
- `TokenSurface`: `hook_recall`: the same hook's Z1 prompt-recall section (docs/plans/2026-09-26-z1-prompt-recall.md).
