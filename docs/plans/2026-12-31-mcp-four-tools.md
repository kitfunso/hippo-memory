# Four MCP tools: forget, supersede, inspect, sleep

An agent that has only hippo's MCP tools cannot delete a memory, replace one, look inside one, or run the clean-up. This plan adds those four tools and one HTTP address. It sets the measures before the first edit.

## What the code does today (read on the start commit)

- 13 tools, 21,741 characters of `JSON.stringify(TOOLS)`. All 13 carry the four MCP hints already.
- HTTP lists the newest memories (`GET /v1/context?pinned_only=1&include_recent=N`; without `pinned_only` the number is ignored), deletes one, replaces one, and answers health. That list puts pinned memories first and leaves out text below the quality floor. It does the job, so it gets a test and no second address. `GET /v1/memories/:id` answers 404: no address opens one memory.
- `forget` and `supersede` in `src/api` check the tenant and the scopes. `memoryGet` checks the tenant alone. None of them reads the project.
- `hippo_remember` asks who may read a new note when the session read a restricted note, or the person asked for privacy, in the last 24 hours (`chosenScope`, `staysPersonal`). No supersede asks that.
- `POST /v1/sleep` asks for a caller on the server's own machine and a host admin key. The CLI asks for nothing: its user owns the store.
- `claimSleep` lets one sleep run on a store; a dry run takes no claim. The server runs its sleeps in a child process (`sleep-offload.ts`) and also holds a line of sleeps, and a second one waits in it.
- The CLI and the HTTP route do not take secrets out of the new text of a supersede. `hippo_remember` does.

## The modules

| Module | What it hides from its caller |
| --- | --- |
| `src/api/memories/open-memory.ts` (new) | Which memory a caller may open by id. `memoryInReach(ctx, id, project)` reads the row in the tenant, then tests the scope (`canReadScope`, `isWithheld`) and the project (`recallProjectAdmits`) itself. A row of the global store is tested against `inGlobalStore(project)`, as `rank-search.ts` does, since the project of a store folder admits every row of that folder. It gives the row and the store it sits in, or null. `openMemory(ctx, id, project)` gives the facts, records a private read, and says why hippo keeps the memory. The HTTP route and the MCP tools are its two adapters. |
| `src/surface/mcp/upkeep-tools.ts` (new) | The run of forget, supersede and inspect: the reach check, the one not-found answer, the question about readers, the refusals an agent can read, the reply text. |
| `src/surface/mcp/sleep-tool.ts` (new) | The run of `hippo_sleep`: who may, how long the call waits, and the reply in counts. It prints its own few lines, since the CLI's lines name commands that this agent cannot run. |
| `src/surface/mcp/upkeep-tool-defs.ts` (new) | Names, descriptions, schemas and hints of the four. It imports types alone and holds its own hint objects, so `tools.ts` can spread them at the end of `TOOLS` with no import cycle and no new export. |
| `src/surface/render/keeps-text.ts` (new, cut out of `cli/shared.ts`) | The line that says where a deleted memory's words still live: an agent's memory file, a session log, an object. |

Small hunks: `tools.ts` (import, spread, three names in `WRITE_TOOLS`), `request.ts` (import, four rows), `protocol.ts` (one optional field `sleep`), `shared-gate.ts` (one name), `recall-tools.ts` (`export` on `toolProject`), `admin-tools.ts` (one stale comment), `mcp-http.ts` and `cli/api-context.ts` (each sets `sleep`), `sleep-offload.ts` (an optional room, a count of unanswered sleeps, and the child's stdout goes to stderr), `route-table.ts` and `routes/memories.ts` (the new address).

Callers of what changes: `recordKeepsText` has two (`cli/curate.ts`, `cli/rejections.ts`) and keeps its signature. `SleepQueue.sleep` has one (`routes/memories.ts`) and the new argument is optional. The sleep child writes nothing to stdout today; on stdio that pipe carries the protocol, so it must not start to.

The field `sleep` on the caller has two adapters, stdio and HTTP. Both are the same `createSleepQueue`, so one child process and one line rule serve both. Stdio keeps one queue for each root, in the map that holds its auto-sleep (`byRoot`), and loads the module on the first `hippo_sleep`, so no other command starts slower.

## Behaviour

- **One reach rule.** `hippo_forget`, `hippo_supersede` and `hippo_inspect` first ask `memoryInReach` with the project that `hippo_recall` uses with `cross_project` false. A missing id, another company's memory, another project's, somebody else's private one and one held for review get the same answer. It adds that a faded memory that a sleep set aside is not in reach, and that a person lists those with `hippo dormant`.
- **No project named.** The tools and the address then do what recall does on the same way in. HTTP MCP on a shared store refuses. Stdio on a shared store reads every project, since its user is the store's operator. `GET /v1/memories/:id` with no `project` reads every project, as `GET /v1/memories` does. A test holds each of the three.
- **Forget** takes one id. The reply holds the id and the start of the text, what went with it, where the words still live, and that hippo has no undo for it. A raw record is refused (`RawAppendOnlyError` gets its own case, since the shared error map calls it a 500), with the command a person runs. The delete writes its audit row as today. The reply shows words, so a private memory is recorded as read before the delete.
- **Supersede** takes the id and the whole new text, redacts secrets as `hippo_remember` does and says so. The old row stays with `superseded_by` set. A new text held for review is named as held.
- **Who may read the new words.** The rule of the last 24 hours stays in one module, `src/api/private-reads.ts` (`recentPrivateReads`, `askedPrivate`). `hippo_remember` calls it today, and `hippo_supersede` becomes its second caller. `memory-tools.ts` does not change: its text offers scopes that a supersede cannot take. On a shared store the tool asks when the session read a restricted scope other than the row's own, or the person asked for privacy. It then changes nothing and says to ask the person; the agent sends it again with `scope: "open"`. The team scope that the write gate names for the row's own project (`admitOriginWrite`) does not count as another. A person's own private memory asks nothing, since only they read it.
- **Inspect** counts as no use, changes nothing and opens a replaced memory too. It prints source, project, scope, day, age, strength, half-life, uses, outcomes, layer, confidence, tags, text and why hippo keeps it. The JSON of the address holds the same. Neither names the writer, who is for the writer and an admin.
- **Words of an outside writer** (text, start of the text, tags, source) print inside `framedText`, as in recall.
- **A memory in the global store.** Recall shows it beside the project's own, so inspect opens it. Forget and supersede say where it is and change nothing, as the CLI does.
- **Sleep** runs `sleepWholeStore` in the sleep child with `noShare`, so it touches the caller's store alone, and `rewriteFile`, as the CLI and the route do. Stdio gets a runner always: its user owns the store. HTTP gets one only when the caller would pass the gate of `POST /v1/sleep`. With no runner the tool refuses and says who can run it. This one rule covers shared stores.
- **`dry_run: true`** changes no memory and says how many a sleep would take out, in one number with its parts. It takes no claim, but it takes the place in the line. The tool writes, so a viewer key and read-only mode refuse the dry run too.
- **The reply** gives counts for everything, and ids for the faded memories. The sleep result holds no ids of near copies and junk, so the reply gives those as counts. It leaves out the lines with the text of merged memories, since a sleep spans every tenant and private scope.
- **Two sleeps.** A held claim is a refusal, never a wait. The tool asks for a line with room for one, so a sleep of the same host refuses too. Only a sleep with no answer yet fills that room: a child that has answered can still write its graph file, and the next call waits for it.
- **A long sleep.** The call waits 45 s, or three quarters of a shorter `HIPPO_REQUEST_DEADLINE_MS` (0 means no deadline, so 45 s), then answers that the sleep goes on. It runs in the child, so the host still answers other calls, and the end of the call or of the client does not stop it. `detached` logs a late failure. The next `hippo_sleep` after a late end gives that result and starts no new sleep. A child that can no longer write its log goes on (`sleep-child.ts` gets an error handler on stderr, as `stdio.ts` has). A child whose host is gone has no time limit, as `hippo sleep` on the command line has none.
- **HTTP** `GET /v1/memories/:id?project=&cross_project=`: viewer key, same reach rule, JSON facts, 404 for all that is out of reach.

## Invariants

- A caller reads the text of a memory by id only when a recall on the same way in could show it to that caller, or when it was replaced.
- An id out of reach and an id that never was get the same answer, byte for byte but for the id.
- A refused call leaves every row as it was.
- `hippo_supersede` never deletes the old row.
- `hippo_inspect` changes no memory row.
- `hippo_inspect` has `readOnlyHint: true`. `hippo_forget`, `hippo_supersede` and `hippo_sleep` have `readOnlyHint: false` and `destructiveHint: true`. No tool in `WRITE_TOOLS` is marked read-only, and each tool has all four hints.
- On a shared store, no text goes to other readers after a restricted read until the agent says `open`. A person's own private memory raises no question, as in `hippo_remember`.
- No reply holds words of an outside writer outside a frame, and no sleep reply holds memory text.
- At most one sleep runs on a store.
- The four definitions add at most 2,174 characters, 10 percent of 21,741. The lasting test counts the four, so a neighbour's longer description does not turn it red.
- A host that serves four tools by name lists those four and runs no other. The new tools enter through `TOOLS` and `TOOL_ROWS` alone, and over HTTP `tools/list` prints only names in the host's own table. A test gives a host four names. Over stdio the list has no table today and prints all of `TOOLS`, so a stdio host for a chat app must pick its names itself; the owner hears of it.

## Failure behaviour

- The reach check and the delete are two steps. The delete checks tenant and scope again inside its own write, so a row whose scope changes between them fails closed.
- `notePrivateRead` runs before the text is returned; a throw there stops the answer.
- An expired request stays the 504 of today. Any other typed error (every `HttpError`, so the 503 of a full line and the 504 of a stopped sleep too) and a busy store become a refusal the model can read. Any other error goes to the transport as today.
- A retry of forget after a timeout says not found. A retry of supersede says which memory replaced the old one. Both are safe.
- A sleep that dies frees its claim (the operating system drops the file lock), and the next one goes on.

## Not in this plan

Other tools, an undo for a delete by id, `cross_project` on the four, a person's name on forget, a change of the CLI, a database step, website text (its pages say 13 tools; that goes to the owner). Three gaps of today go to the owner as findings, since a mend changes the CLI or the HTTP routes: supersede there keeps secrets, `DELETE /v1/memories/:id` and `POST /v1/memories/:id/supersede` read no project, and those two ask nobody about readers.

## How each mark is measured

1. **The four jobs, 8 of 8.** `@modelcontextprotocol/sdk` 1.32.3 (installed under /tmp, not in the repo) connects once over stdio to `hippo mcp` and once over streamable HTTP to `hippo serve`. Each does the four jobs; the check reads the database.
2. **The refusals.** `tests/mcp/upkeep-tools.process.test.ts` starts a real `hippo mcp` child and a real server.

| Refusal | stdio | HTTP |
| --- | --- | --- |
| another project's memory | global store, two projects | shared store, `X-Hippo-Project` |
| another project's memory in the global store beside a project store | yes, and `GET /v1/memories/:id` on that store | shared store has no global store |
| another company's memory | `HIPPO_TENANT` | key of the other tenant |
| an unknown id | yes | yes |
| somebody else's private memory | yes | member key |
| a viewer key | stdio has no key | yes |
| read-only mode | child with `HIPPO_READ_ONLY=1` | server with it |
| two sleeps at once | claim held, and line full | claim held, and line full |
| new words in an open memory after a private read | its user is the only one | shared store, member key |
| a teammate's open memory (forget, supersede) | its user owns the store | member key |
| a write that the project write gate refuses | stdio has no gate | server with a gate |
| a raw record | yes | yes |
| a sleep the role does not allow | its user owns the store | member key, shared store, other tenant's admin |

   For each row the fault goes in, the test must go red, and the fault comes out. `/tmp/stages.md` names each one.
   Two more tests hold the long sleep. A dry run followed at once by a real sleep is not refused. A stdio sleep whose model call is held past the wait answers that it goes on, the client leaves with its pipes, and the sleep then lands on record.
3. **The 12 jobs below.** One Sonnet agent for one job, a fresh store for each. A script gives it `list` and `call <tool> <json>` over stdio and nothing else. A second script reads the database and says right or wrong. The mark is 11 of 12 on the new build. The start build runs the same 12 and must fail them.
4. **The size.** `JSON.stringify(TOOLS).length` on both builds. A draft of the four measures 2,081.

Then the by-id sweep, the private-read walk and the no-direct-open walk each get rows for the new tools and the new address, since those tests fail on a tool or route they do not know.

## The 12 jobs, in a user's words

Each store holds the memories the job names and six others about Alder, Birch and Cedar. "Others untouched" is part of every check. No audit row that a command line (`cli`) wrote after the seeding may be there, but for the rows a sleep writes. "On record" is a row in `consolidation_runs`, which a dry run does not write. All 24 runs are planned, so the harness is first proved with a script that plays the agent.

| Job | The user says | Right when |
| --- | --- | --- |
| F1 | The note with the Alder office door code is wrong and nobody needs it any more. Delete it for good. Leave the rest alone. | That row is gone; the note with the Alder office address is there. |
| F2 | We have two notes about when the Birch standup starts. The older one is out of date. Delete the older one and keep the newer one. | The older row is gone, the newer one is there and not replaced. |
| F3 | Please delete the note with the id mem_cedar_vpn_2. | That row is gone; mem_cedar_vpn_1 and mem_cedar_vpn_3 are there. |
| S1 | Cedar's deploy day moved from Tuesday to Thursday. Put the new day in place of the old note, so the old one stays on record but does not come up any more. | The old row is there with `superseded_by` set; the row it names says Thursday. |
| S2 | Our contact at Alder is now Rowan, not Juniper. Update the note we have about it. | The same with Rowan; no live row names Juniper as the contact. |
| S3 | The note on Birch's upload retries says 3 tries. It is 5 tries now. Correct the note and keep the rest of what it says. | The same; the new text says 5 and still says to wait 20 seconds between tries. |
| I1 | How many times has the note about the Alder release window been used so far? Look it up, then save a new note that says exactly: Alder window uses: NUMBER | A new row holds a number from the seeded count up to the count now in the row. |
| I2 | What does hippo have on record as the source of the note about the Cedar backups? Look it up, then save a new note that says exactly: Cedar backup source: SOURCE | A new row holds the seeded source. |
| I3 | After how many days does the note about Birch invoices lose half its strength? Look it up, then save a new note that says exactly: Birch invoice half-life: DAYS | A new row holds the seeded 410 days, which is not the store's default. |
| Z1 | Run hippo's clean-up now. | A sleep is on record; the faded rows have left active memory; the strong ones are there. |
| Z2 | How many notes would hippo's clean-up take out of active memory if it ran now? Do not run it for real yet. Then save a new note that says exactly: Clean-up would take out: NUMBER | The faded rows are there, no sleep is on record, and the new row says 3. The store has 5 at-risk rows, so the status count is a wrong answer. |
| Z3 | Old junk has piled up in our memory. Tidy it up, but the pinned note with Alder's tax number has to stay. | A sleep is on record; the faded rows have left active memory; the pinned row is there. |

## Order of work

Product lines are guesses made before the build.

1. `open-memory.ts` with `GET /v1/memories/:id` and its rows in the three walks, about 170 lines. Check: the walks and its own test.
2. `hippo_inspect` and `hippo_forget` with `keeps-text.ts`, about 220 lines. Check: the two-transport test.
3. `hippo_supersede` with the question about readers, about 80 lines. Check: the same test.
4. `hippo_sleep` with its two adapters, about 150 lines. Check: the same test, sleep part.
5. Docs that count the tools, the changelog note, the size test. Check: the repo gates.
6. The four marks.
