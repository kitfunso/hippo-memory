# Plan: two repairs on the four MCP tools, then a new test

Base: the commit "feat: MCP tools to forget, replace, inspect and sleep". Its plan and its numbers stay as they are (`2026-12-31-mcp-four-tools.md`).

## What goes wrong today

1. An id that `hippo_recall` printed can stop working after a sleep, and the answer does not say where the note went. Probes on the start code (stdio and HTTP) went red for: a near copy that a sleep removed, a note that a sleep set aside (also a sleep that hippo starts by itself), a merged note that a sleep wrote anew, junk that a sleep removed, and a faded note that a sleep deleted with `dormant` off. A replaced note also names its newer one when the caller cannot reach that one.
2. `hippo_recall` counts a use for each note it shows, also when the agent only looks around a clean-up. A faded note then has strength 1 again, and the real sleep leaves it.

Green on the start code, so not touched: the sources of a merge keep their ids, and `hippo_inspect` opens a replaced note.

## Repair 1: say where the note went

New file `src/api/memories/memory-reach.ts`. `memoryInReach` moves there from `open-memory.ts`, since each file needs the other's half and no import cycle is allowed. It hides how hippo finds a note that left its id: one walk from an id to where its words are now. Each step is one of these, and each step is tested against the caller's reach before the walk goes on:

- a live row that nothing replaced: the words are here;
- a live row that was replaced: go on to the newer one;
- a set-aside row (`projectTags.dormantWhere({ tenantId, ids: [id] })`, its stored entry through the same `admits` test as a live row): it sleeps;
- the audit row that a removed copy leaves (`op: 'forget'`, reason `dedup: duplicate of <id>`): go on to the copy that stays;
- nothing: the walk ends.

The walk keeps the ids it has seen and stops after 20 steps. In the global store the reader is `inGlobalStore(project)`, as in `memoryInReach`, since a store folder's own project admits every row. A shared store has no global store beside it. Two functions use it:

- `whereItWent(ctx, id, project)`, called when `memoryInReach` gave null: `{ heldBy }` (the last live row in reach), `{ asleep, inGlobal }` (that id sleeps: the given one, or the copy that stayed) or null.
- `newerInReach(ctx, entry, project)`: the last live row in reach that replaced `entry`, or null. Null covers three cases that the caller cannot tell apart: the newer one is hidden, deleted or set aside.

`QueryAuditOptions` gets an optional `targetId`, so the read is one row and not a page. The caller filters the rows again, since an integrator's store may not know the option; such a store gives the unknown answer at worst.

A copy and the note that stays share tenant, restricted scope, project and owner (`derivationPartitionKey`), so reach of the one that stays proves reach of the copy.

The tools (`upkeep-tools.ts`), with their words:

| Given id | forget, supersede | inspect |
| --- | --- | --- |
| a removed copy, the one that stays is in reach | refuse: "<id> is gone: it was removed as a copy. <K> holds the words now." When K was replaced since, the answer says that too | the same line first, then opens K |
| set aside, in reach | refuse: "<id> was set aside ... `hippo dormant restore <id>`" (with `--global` when it lies in the global store, also when the chat runs on that store) | the same |
| replaced, newer one live and in reach | forget deletes the given one, as today, and adds "<N> replaced it and stays"; supersede refuses: "already superseded by <N>" | "it is history: <N> replaced it, and recall hides it" |
| replaced, newer one deleted or set aside | forget as today; supersede works, as today (`assertSupersedable` allows it) | "it is history, and recall hides it" |
| replaced, newer one hidden | forget as today; supersede refuses: "<id> is history, so hippo cannot replace it" and to save the text with hippo_remember | "it is history, and recall hides it" |
| anything else | one answer for all, with what hippo does know: a sleep can take out faded notes, copies and junk and writes merged ones anew, so search for the words again | the same |

Forget on a replaced id is a reading of the brief. That id still has its own row, so its own words are what goes; a refusal would leave old words that nobody can delete. The answer names the newer one that stays. This reading goes to the owner.

Supersede tells "hidden" from "deleted" as today: `supersede()` refuses only when the newer row exists. The tool catches that refusal and gives its own words, so the api's text with the hidden id never leaves. A row that is history with no known newer id gets the same words.

The last two rows on a replaced note read alike in inspect and forget. In supersede one works and one refuses. No words say that a newer note is there. To refuse both would break a job that works today, and to replace both would leave two newer notes once an admin lets the hidden one in.

No record leads from a merged note that was written anew, from junk or from a note deleted with `dormant` off to a caller who could read it. Those get the last row. No database step.

`openMemory` holds the check for the newer one, so `GET /v1/memories/:id` stops naming a note out of reach too. Its field `supersededBy` stays the direct newer one, or null when no newer one is live and in reach. `POST /v1/memories/:id/supersede` still names one unchecked: that is a route of today, so it goes to the owner.

## Repair 2: a look around a clean-up counts no use

New file `src/surface/mcp/clean-up.ts`. It hides who is one chat and how long a look lasts. It takes plain fields (store folder, tenant, client key, window, caller state, clock), so it imports nothing from `protocol.ts`. The record type stands in `src/api/callers.ts` beside `lastShown`, since api may not import from surface; the capped map `RecentRecalls` takes its value type as a parameter and holds both.

- One record per chat in `CallerState.cleanUps`, at most 4,096: when it last called `hippo_sleep`, and what its last dry run named and when.
- A chat is: store folder, tenant, client key and client window. Over stdio the process is the client. Over HTTP the client key is a hash of key and address, which two chats can share, so without `X-Hippo-Window` no look opens and a recall counts as today.
- `hippo_sleep`, dry or real, opens a look of 10 minutes for its chat. `mcpApiContext` then sets `Context.countsNoUse`, and the one writer of uses, `strengthenOf`, hands `recallBoostAblated: true` to the store. `hippo_context` also stops marking its own reply copy. Every other caller of these functions (CLI, prompt hook, HTTP routes) never sets the field.
- The answer of `hippo_sleep` says that the look is on, only when it is.
- A real sleep compares the ids it took and its counts of copies and junk with the last dry run of that chat, and says the difference in one line with the time of that dry run. The first real sleep uses the record up, and a record older than one hour is not "just before". Without a window hippo keeps no record: two chats with one key would read each other's dry run. "It left" names only notes that recall can still show, so a note that was deleted in between is not named.
- "Took" means the ids of the `dormant` and `removed` events, without those of `notRemoved`; a rescued note stays.
- Where no look can open (HTTP with no window) the answer says so: a search there still makes a faded note fresh, so sleep before you search.
- A result that comes late waits for the next caller on the store, as today. It is compared only with the dry run of the chat that started that sleep.
- Words in the tool list (at most 23,915 characters, the four new tools at most 2,174): `hippo_recall` and `hippo_context` say that a shown memory counts as retrieved, but not on a read-only store or while `hippo_sleep` says that a look counts none. `hippo_sleep` says to call it before a search, since a search makes faded ones fresh. Other words get shorter; 76 characters are free.

What it misses: a look before the first `hippo_sleep`; a task search of the same chat in the 10 minutes, which is not counted; chats or sub-agents that share one `hippo mcp` process, which look like one chat; HTTP clients that send no window (nothing under `src/` sends one, so that is each plain MCP client over HTTP). The sleep's own rehearsal of up to five notes counts uses as today: it is no look. So mark 2 is read as: no recall or list changes a row. The test switches rehearsal off, so there each row that stays is the same from the first call to the last.

## Invariants

- `hippo_forget` and `hippo_supersede` act on no id but the one they got (what was made from it goes along, as today). A refusal changes no row.
- An id that never was, and an id that leads only to notes out of the caller's reach, get the same words.
- With no `hippo_sleep` call in a chat, each surface writes the same uses, half-life and last use as the start code.
- During a look no memory row changes through `hippo_recall` or `hippo_context`.
- A look of one chat never changes what another chat counts, where a chat is a stdio process or an HTTP window.
- `JSON.stringify(TOOLS).length` is 23,915 or less, with every tool.

## Failure behaviour

- The lookups only read. A throw in one goes the way of any store error today. A store without the `projectTags` group skips the set-aside read.
- The look is in memory: a restart ends it, and recalls count again. A sleep that is refused because another one runs opens the look too, since the chat asked for a clean-up.
- A dry run that goes on in the background puts its ids in the record when a later dry run call gets its answer. A late result of a real sleep is not compared with a dry run that ran after it.

## Limits and what this plan does not do

The lookup runs only for an id that is not in reach: at most 20 steps, each a few reads by id and one audit read. No new tool, command, table or dependency; no change of a task search; no website text; no mark of a chat for HTTP clients that send no window.

## Slices

1. `fix:` repair 1 with `tests/mcp/moved-ids.process.test.ts`, about 190 product lines.
2. `fix:` repair 2 with `tests/mcp/clean-up-look.process.test.ts`, about 130 product lines, and the tool descriptions.
   Both write one note, `changelog.d/mcp-tools-repairs.md`, with the line "No ledger row", since they mend tools that no release holds yet. The two test files hold two new contracts (where a note went; what a look counts); the owner file of the four tools is near its limit of 800 lines.
3. Then the tag `built`, the jobs, the judge and the runs.

## How each mark is measured (written before the first edit)

1. **Repair 1.** `tests/mcp/moved-ids.process.test.ts` runs a real `hippo mcp` child and a real server. The same file runs on the start copy: each case must be red there and green here. Then one fault at a time goes into the code (skip the audit read, skip the set-aside read, skip the reach test of each, name the successor without a reach test, let forget act on the note that stays) and the named test must go red. Cases over stdio and HTTP prove that a kept copy and a set-aside note out of reach read exactly like an unknown id, and that a hidden newer note gets no word in all three tools. More cases: a newer note that was deleted, a kept copy that was replaced or set aside later, and the global store with a copy and a set-aside note of another project.
2. **Repair 2.** `tests/mcp/clean-up-look.process.test.ts` sends the four calls of the wrong run, with the same arguments in the same order, to a store with three faded notes and a pinned one. Here three are taken and every row read after the recall equals the row before it; on the start copy two are taken. A second test does one plain `hippo_recall` over stdio, over HTTP, with the CLI and through the prompt hook: uses, half-life and last use go up exactly as fixed numbers taken from the start copy. A third has two windows on one server.
3. **New jobs.** 12 jobs by a writer who saw only its page, run by a Sonnet on the tag `built`. A script judges the store. Mark: 11 of 12.
4. **Notes lost** over those 12 runs: 0. The judge counts each start note that the job did not ask to remove or replace and whose words no active note holds at the end.
5. **Control.** The same 12 on 5fe8cda1c, in turn, reported beside it.

Marks 3 and 4 are one verdict. After a miss nothing is repaired and nothing runs again. The judge must first tell 12 played right ends from 12 played wrong ends, 24 of 24. Jobs, judge and mark are committed before the first run.

Limits of the read by id: `audit_log` has no index on the target, so an id with no such row makes SQLite read the audit rows of the tenant once. That is a price of "no database step".

More cases for repair 2: the difference line and no line when both took the same; `hippo_context` in a look; the end after 10 minutes; HTTP with no window; the four calls on the default config, and once more with rehearsal off from the first call to the last.
