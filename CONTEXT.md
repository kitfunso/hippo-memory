# hippo

hippo-memory is a memory store for AI agents. Track W adds a work queue to it, where runtimes
claim cards. These terms have one fixed meaning in the hippo code, the `hippo` CLI and ROADMAP.md.

## Language

### Memory lifecycle

**Dormant memory**:
A memory moved out of active memory instead of being deleted: sleep's decay pass when it
faded (`dormant.enabled`, on by default), an imported agent memory whose note was deleted,
`hippo projects repair`, or `hippo audit repair` setting aside an automatic memory with a certain
defect, which sleep and the daily runner also do once per store after an upgrade. It keeps its content and can be restored or forgotten for good until
`dormant.retentionDays` expires it. A memory audit repair set aside comes back `verified`.
_Avoid_: archived memory (the raw archive keeps metadata only), deleted, cold

**Automatic memory**:
A memory hippo wrote without a person choosing the words: session capture, git learning,
a sleep merge, a compaction memory, an extracted fact or a DAG summary, at confidence observed
or inferred, and a promoted or shared copy of one. Only automatic memories are held to the quality check (`src/base/memory/memory-quality.ts`);
one with a certain defect is never reused by sleep or shared, and `hippo audit repair` can set
it aside. A person's memory is never judged on its wording.
_Avoid_: auto memory (Claude Code's own feature), generated memory, low-quality memory

**Rebuild hold**:
A dirty DAG summary whose rebuild failed 3 times in a row. Sleep keeps it dirty and does not send
it to the model until its hold time passes. The first hold is one day; each further failure doubles
it, up to seven days. A rebuild that lands ends the hold. A provider outage does not count as a
failure. `hippo sleep` shows `N held` in the DAG rebuild line.
_Avoid_: backoff state, retry lock, quarantine

**Empty extraction mark**:
Sleep's note that extraction found nothing to keep in a source memory's current text: the model
returned an empty array, or every fact it returned was refused by a rejected value. A reply whose
facts fail the quality check leaves the source unmarked. Sleep skips the source until its text
changes or 30 days pass, and the sleep result counts it in `extractionHeld`. Later memories are
offered in its place.
_Avoid_: zero-fact tag, extracted flag

**Day of saving**:
The local day on which the words of a memory were saved (`savedAt` in `src/base/memory/saved-day.ts`),
printed once beside its text and sent as `savedOn` in JSON. A row made from other memories takes the
day of its oldest source. Hippo prints no day when that day is not known, or when the text changed
at a connector after the first save.
_Avoid_: created date (the row's own stamp, which can be the day of a sleep), event date, valid from

**File note**:
A memory that `hippo import` made with `--file`, `--markdown` or `--vault`, so others can have written
its words. It carries the tags `untrusted-origin` and `origin:file` and prints in a frame that says so.
The frame is its only difference: search, rank and import treat it as before, and sleep keeps the
person's own copy of the same text.
_Avoid_: untrusted import (nothing is refused), quarantined note, external memory

**Churn-stale memory**:
A memory whose named file, code symbol or `npm run` script changed or disappeared in its own
repo's git history after the memory was stored or last confirmed (`churnStaleness.enabled`, off by
default). Tagged `churn-stale`, it ranks at half weight until a positive outcome confirms it.
Never deleted for it.
_Avoid_: invalidated (the commit-message path, which halves half-life), outdated, expired

**Superseded memory**:
A memory replaced by a newer one that states the changed fact: `superseded_by` names the
replacement. Context never injects it; recall and explain skip it unless asked
(`--include-superseded`, `--as-of`).
An explicit supersede sets it (`hippo supersede`, `POST /v1/memories/:id/supersede`). Capture also sets it
when a stated rule replaces a copy of its own text, or says a code span in backticks "is no longer" the one in use (a lost role, not a fixed fault).
ROADMAP Z6's "retired" means superseded or invalidated, never deleted.
Any `superseded_by` value marks it, even an empty one. A write stores an empty link as none, and store
schema v63 cleared the old ones; a blank planted by raw SQL still reads as superseded until a write rewrites it.
_Avoid_: deduped (sleep's dedup deletes a near-copy outright), dormant, stale

**Confidence tier**:
Why hippo believes a memory, stored with it: verified (a person vouched), observed, inferred, or
stale (an invalidation or a decision that replaced it withdrew trust). Only those two acts write
stale.
_Avoid_: confidence score, trust level, stale for an old memory (that is aged-out)

**Aged-out memory**:
An unpinned memory below verified that nobody retrieved for over 30 days. Derived when read and
never stored: it shows as `<tier>, aged`, warns, and replay skips it.
_Avoid_: stale (that is a confidence tier), expired

**Invalidated memory**:
A memory a commit message or `hippo invalidate` named as replaced: tier stale, tagged
`invalidated`, half-life halved once; invalidating it again changes nothing more. Pinned memories
are skipped.
_Avoid_: superseded (that has a replacement row), churn-stale

**Live memory**:
A memory that is not superseded, is a raw receipt or distilled, and is not quarantined. The
dashboard shows and counts only live memories.
_Avoid_: current memory, active memory (a task snapshot's status)

**Raw receipt**:
A `kind='raw'` memory: a connector message or imported note, append-only. Sleep never
deletes one; only the raw archive removes it.
_Avoid_: raw memory, transcript

**Lead-in**:
The conversation text that came just before a memory, saved with it in the optional `lead_in`
field. Search matches its words, recall shows it above the memory, and `remember --extract` reads
it as context. It is not part of the content: duplicate checks and rejections compare the
identity text (content plus lead-in), the trigram index ignores it, and sleep never merges a
lead-in row.
_Avoid_: context (the `hippo context` command and the `Context` type), surrounding text

**Compaction memory**:
A memory `hippo post-compact` saves from one item of the summariser's "Memories for hippo" list:
tagged `compaction-memory`, source `compaction:<session id>`, kind distilled, confidence observed.
It fades like any other memory. An item that restates a memory the project already holds is not
saved again; when another session restates it, that memory is strengthened as a recall would. The session that
compacted is not shown it again in its own prompts.
_Avoid_: summary memory (the summary lives in the compaction record), snapshot (the task snapshot is a different thing)

**Keep rule**:
A tag and a source prefix that together keep a memory out of automatic deletion; today one pair
per imported agent memory tool. Both must match, because a merge copies a source's tags onto
a row whose source is `consolidation`. `canAutoDelete` (`src/base/memory/keep-rules.ts`) and
`AUTO_DELETABLE` (`src/store/sqlite/runtime/rule-sql.ts`) apply it and change together.
`hippo forget` and `hippo supersede` still work on a kept memory.
_Avoid_: pin (a person sets that), retention policy, allowlist

**Forgotten mark**:
What the delete of a memory by a person leaves: a keyed hash (HMAC) of the words of the memory and
of each of its sentences, with the time of the delete, in one tenant, scope and project. A save from
a chat leaves out a text that was said before that time and holds those words. A mark holds no text,
and `hippo remember`, an edit, an import and a sync never ask about it.
_Avoid_: tombstone (the exact digest that `hippo reject` leaves), block list

**Imported agent memory**:
A memory hippo copied from another coding agent's own memory: a Claude Code auto memory note, a Codex memory, and the
like. It follows its source item: kept while the item exists, superseded when the item changes, set aside as dormant
(restorable) when the item is deleted.
_Avoid_: synced memory, external memory, auto memory (Claude Code's own feature)

**Session ring**:
The in-memory list of one caller's last recalls in one session on one surface; the anchoring hint reads it, and each
surface keeps its own.
_Avoid_: session cache, recall log

**Token ledger**:
The record of every block of memory text hippo handed an agent: surface, session, estimated
tokens, and whether it was sent or skipped as unchanged. Counts only, never the text.
_Avoid_: usage log, telemetry, cost log

**Recall trace**:
The record of one recall: when, the tenant, the session, the caller's id (the audit log's actor, never a name),
the query's hash and length, and the ranked memory ids. Never the query text. Only the delivery ledger's prune
removes old traces, so the caller's id lives as long as the trace. `hippo audit prune` clears audit rows, not traces.
_Avoid_: recall log, search history

**Delivery ledger**:
The optional record of the per-prompt hook, run locally or forwarded to a server, an agent's `hippo context` call, the two compaction
hooks (`pre-compact` and `compact-resume`), `session-end` and each failure `capture-error` logs: one event per call, and for a
prompt or context call one row per candidate memory, saying whether it was emitted, reused or
rejected and why. A full Claude Code session end adds a `session-link` row for each pull request the session
opened and a `delivery-confirm` row for each block its transcript shows it was given, read only from lines that
carry that session's id or none. Ids, refs, hashes, counts
and reasons only, never the text. Off by default; kept 90 days.
_Avoid_: delivery log, trace, telemetry

**Delivery class**:
What happened to one lesson in one session, read from the delivery ledger and the host
transcript: not written, not retrieved, rejected, delivery unconfirmed, delivered with application
unknown, applied but wrong, or applied with a supporting outcome. A case the evidence cannot
decide is `indeterminate`, with a reason. Application comes only from a label, never from delivery.
_Avoid_: delivery status, outcome (an outcome is one of the label's signals)

**Delivery evidence**:
What the delivery ledger says one tenant's session was delivered: its turns in time order with the memory ids each
emitted or reused (a duplicate fire of a turn adds its ids to that turn, and each id carries the time of the earliest row that confirmed it, else of the earliest row that emitted it, else of the earliest row that reused it), its tool failures, the sub-agent events it leaves out, and the gaps it cannot fill (no rows,
no table). An id is `emitted` on the ledger's word alone and `confirmed` only when the host's own record agrees with a row that emitted it.
Read only; `readDeliveryEvidence` returns it.
_Avoid_: delivery log, ledger dump

**Outcome evidence**:
One outcome a source system reports for a session's work: the subject, the signal (resolved check, failed check,
explicit correction, revert, repeated error or unknown), the source and rule, when it was seen, and any outcome it
reverses. It credits a memory only through `attributeOutcome`: a label names the memory, the session delivered it
at or before the outcome (the outcome time needs a `T` between the date and the time and a zone of `Z` or
`+hh:mm`/`-hh:mm`, and must name a real date and time), and the delivery is confirmed. The outcome and
the delivery evidence must name the same tenant and session, and the delivery evidence must name no gap.
Every other case is unknown.
_Avoid_: feedback, credit, result

**Failure log**:
Every failed tool call the capture-error hook sees, stored as a memory or not: outcome, session,
tool, the routine rule that skipped it, and hashes of the error, never its text. Kept 90 days.
_Avoid_: error log, failure history

**Mirror**:
A file derived from `hippo.db` and written after the change commits: the markdown files,
`stats.json` and the conflict files. Never the source of truth; a failed mirror write warns and
the change stands. `index.json` is a file of older versions. Hippo no longer writes it, so read the store instead.
_Avoid_: cache, index (for the markdown files)

**Repeat**:
A rated failure (stored, duplicate or store-failed, from a session with an id) whose signature
another session hit first. Repeat-error rate compares repeats per session between a hippo arm and
a holdout arm; it is never reported as one absolute number.
_Avoid_: duplicate (that is a lesson hippo already holds), recurrence

**Lesson**:
A live memory that is not raw, as the dashboard's Lessons view lists it, grouped by origin from its
source and tags. A failed-command lesson "came back" when a **Repeat** of its signature arrives at
or after the lesson's creation. The view shows counts per lesson and per window, never a rate or a
percent (see the repeat-error rate).
_Avoid_: learning, insight; "stopped a repeat" (the view counts, it does not prove)

**At-risk memory**:
An unpinned memory whose strength, projected 30 days ahead, falls under 0.2. The dashboard's
Health view counts and colours projects by their share of these. A pinned memory is never at risk.
_Avoid_: fading (that is the 0.2 to 0.5 band), weak, stale (that is a confidence tier)

### Access

**Origin project**:
The lowercased project a memory was captured in (`origin_project`). An empty string means
user-global, shown as Global; null means a row from before schema v39, shown as Unassigned.
The Health view groups memories by it. Unlike scope, it grants no access.
_Avoid_: project scope, workspace, repo (for the grouping)


**Scope**:
The access boundary of a memory's source, one channel or one repo (`slack:private:C123`,
`github:public:org/repo`), stored on the memory. Null means no boundary.
_Avoid_: ACL, permission, visibility

**Restricted scope**:
A scope default recall hides: `<source>:private:*` (including `quarantine:private:*`), or a
quarantine bucket such as `unknown:legacy`. Reading one means naming it.
_Avoid_: private scope (it covers quarantine too), secret scope

**Private read**:
The record that a shared store showed a person text of a restricted scope, or took a note from them in
one. A note saved from that person's session keeps that scope.
_Avoid_: access log, audit event

**Scope grant**:
Permission for one member API key to read one restricted scope. Admin keys, stdio MCP and
the local CLI's reads need none. While `hippo serve` runs, `hippo remember`, `forget` and `promote`
use its member key unless `HIPPO_API_KEY` is set.
_Avoid_: ACL entry, share, permission

**Store group**:
A named set of store methods a store sets whole. Four are required; a surface proves an
optional one at boot, except a fallback group, which an api feature reads where it states its
fallback.
_Avoid_: capability

**Database grant**:
The value the SQLite adapter makes that lets one hippo.db open use a runtime, a request's
session or the worker fence (`DbGrant`).
_Avoid_: grant alone, which reads as a **Scope grant**

**Auth resolver**:
A function the server asks to vouch for a bearer token that is not an API key. Tokens are routed
by shape: an `hk_` token goes only to API-key validation, any other token only to the resolver.
Returns a tenant, subject, role and scope grants, or nothing (a 401). It throws only when its
upstream is down; a throw or a missed deadline is a 503, which a stream heartbeat skips rather than
treating as revocation. It runs on every authenticated request and every stream heartbeat, so it
must be cache-backed. Its admin role is tenant admin: no other tenant's audit log, no host-wide
sleep. It can mint and revoke member API keys only. A key a member mints for itself expires; a
member key an admin mints expires after 90 days unless the mint names another lifetime or none,
and until then it keeps working after the user leaves the identity provider unless someone revokes it.
_Avoid_: auth plugin, identity provider

**Public JSON path**:
A fixed GET `/v1/` path that `serve()`'s caller pairs with a JSON value (`publicJson`). Anyone can read it, with no key and
under any store, so it must hold nothing secret. The value is serialized once at boot and may be at most 64 KiB; a path a
core GET route already serves is refused at boot.
_Avoid_: public route (the signed connector webhooks are the `webhook-signature` rows of `V1_ROUTES`), open endpoint, metadata route

**Key owner**:
The auth-resolver subject that minted a self-service API key for itself. A member signed in
through the resolver lists and may revoke only the keys it owns; a key an admin or the CLI mints
has no owner.
_Avoid_: owner (alone; a claimant or assignee is something else), creator, minter

**Key expiry**:
The time after which an API key fails on every route. Self-service keys always have one; a key
an admin or the CLI mints has one 90 days out unless the mint names another lifetime or asks for
none. The first key with an expiry raises the store's binary floor, since an older binary would
ignore it.
_Avoid_: TTL (that is the setting, not the time), expiry (alone; a reclaim is something else)

**Audit cursor**:
The time and id where a page of the audit list stopped. The list is newest first, so
`listAuditEvents` resumes with the older events below it. Retention prune deletes events whether or
not they were exported, so an exporter must keep up with the prune window; gaps in ids are normal.
_Avoid_: offset, page token

**Derived memory**:
A memory built from other memories' content: a consolidation merge, a DAG summary or profile, an
extracted fact. It carries the restricted scope of its sources and is never built from sources in
two different restricted scopes, or from a restricted and an unrestricted one.
_Avoid_: summary (one kind only), rollup

**Quarantined memory**:
Connector or member text held for review under a `quarantine:private:<original scope>` restricted
scope. An admin, or over HTTP a reviewer of the scope, approves it (scope restored) or rejects it
(stays hidden, and its text becomes a rejected value unless a scope reviewer rejected it).
_Avoid_: flagged memory, poisoned memory

**Unscreened text**:
A Slack or GitHub message in the store with no sign that the arrival screen read it: no
`untrusted-origin` tag and no review record. One that hippo 1.50 to 2.x screened and passed looks the
same. `hippo quarantine unscreened` lists them; recall still gives them.
_Avoid_: old message, unsafe memory

### Work queue

**Card**:
A claimable unit of work: runtimes compete for one card and the first claim wins.
_Avoid_: task, ticket, job

**Run**:
One runtime's claim of a card, lasting until the card is blocked, reclaimed or completed.
_Avoid_: attempt, session

**Live run**:
The one run of a card that has not ended. A card has exactly one while running or in review, and
none otherwise.
_Avoid_: current run, open attempt

**Run id**:
The number of a run. Quoting the live run's id is how a runtime proves a card is still its own.
_Avoid_: fencing token, receipt, lock id

**Claimant**:
The runtime whose run is a card's live run.
_Avoid_: holder, owner, worker

**Assignee**:
The runtime a card names: its claimant while running or in review, the runtime of its last run once
done or shelved, and none otherwise.
_Avoid_: owner, worker

**Lease**:
The time until which a running card's claimant counts as alive. A lease has expired once that
time has passed, and a running card with no lease counts as expired.
_Avoid_: lock, timeout, TTL

**Heartbeat**:
A claimant's signal that it is still working on a running card, which moves the lease forward.
_Avoid_: ping, keepalive, renewal

**Reclaim**:
The sweep that returns every running card whose lease has expired to ready.
_Avoid_: expiry, steal, requeue, release

**Board**:
Every card in the work queue, laid out in one column per status.
_Avoid_: kanban, tracker

### Hooks

**Hook payload**:
The JSON a host writes to a hook command's stdin at spawn. Optional, and absent only counts as a manual run when the read finished on its own; a read that timed out proves nothing either way.
_Avoid_: stdin text, hook input, hook data

**Payload reader**:
The one function that turns the hook payload of one host event into a capture receipt. It only
reads: no store, no disk. Whether a named file exists is the hook command's check.
_Avoid_: parser, adapter (an adapter is a host's whole integration), handler

**Capture receipt**:
What a payload reader returns: `received` with the fields hippo read, `skipped` with the reason
hippo refuses the payload, or `unavailable` when the read timed out with nothing. It describes the
payload only; the hook command decides what still runs after a skip.
_Avoid_: receipt on its own (a raw receipt is a memory), parse result

**Reply save**:
The save that starts when a reply ends. In Claude Code, Codex and the Copilot CLI it takes only what
the person typed since the last save; in VS Code it is a whole close, because no session end comes.
_Avoid_: turn capture, live save, autosave

**Progress cursor**:
How far capture has read one session's transcript. Capture saves it only after a run that reached
the end, so a run that failed reads the same turns again. It holds a second place for the words the
person typed, which a reply save moves alone.
_Avoid_: turn cursor, position file, bookmark

**Turn file**:
hippo's own copy of a chat, one masked line for each message, for a host that documents no format for
its transcript. Capture reads it as it reads a transcript.
_Avoid_: chat log, transcript (that one is the host's)

**File lock**:
A lock database whose RESERVED lock (taken with BEGIN IMMEDIATE) names the one process allowed to do a piece of local work;
the operating system frees it when that process dies.
_Avoid_: lease (a card's), claim (a spool file's)

**Compaction record**:
The row in the `compactions` table for one Claude Code compaction: `hippo pre-compact` writes it
`started`, `hippo post-compact` moves it to `summarised` and then `done`. It holds the session,
whether a task snapshot was saved, the summary with secrets scrubbed, every item of the "Memories
for hippo" list and how many became memories. It is not a memory: recall, context and sleep's memory
passes never read it. `hippo sleep`, or the daily runner for the global store, finishes one left
`started` or `summarised` for over 10 minutes;
a compaction that never wrote a summary is closed as `no-summary`.
_Avoid_: compaction summary, compaction log, snapshot

**User correction**:
A human message that tells the agent something it just did, said, proposed or assumed is wrong
or unwanted, or turns it against that. A detected one is a candidate lesson, not a stored memory.
_Avoid_: feedback (outcomes are feedback too), complaint, redirect

**Sub-agent transcript**:
The JSONL file Claude Code writes for one delegated agent, in the parent session's `subagents/`
folder and apart from the parent's own transcript. Each turn ends in a text-only message that goes
back to the parent; the last one is its final report. Session-end capture reads only the parent's.
_Avoid_: sidechain log, child transcript

**Task snapshot**:
One session's current task, summary and next step, saved by `hippo pre-compact` or `hippo snapshot
save`. A store holds one active snapshot (one per owner and project on a shared store).
A newer save supersedes it; it closes as `cleared` or `done` by hand, or `session-ended` when its
session ends.
_Avoid_: working state, active task (as a name for the row)

**Session handoff**:
What a session leaves for the one after it: summary, next action, artifacts and constraints. Session
end writes one from the transcript; `hippo handoff create` writes one by hand.
_Avoid_: handover, session summary

**Continuity pointer**:
The one line the per-prompt hook and the text formats of `hippo context` print in place of another
session's task snapshot or session handoff. It names the command that prints the full text. A
session's own snapshot and handoff print whole, as do JSON, MCP and shared stores.
_Avoid_: stub, teaser, short handoff

**User rule**:
A pinned memory that capture saved from a rule the person stated, carrying the `from-user` tag. It
prints under `## Rules from the user` as the person's own words, less a lead label such as `No:`, with no strength, its day of saving behind it, and
`hippo session-rules` sends the newest of them that fit `pinnedInject.sessionRulesBudget`.
_Avoid_: instruction, pinned rule (any pin is one; only a captured, stated rule is a user rule)

**Rule page**:
One page of a person's lasting rules that `hippo rules build` makes from the messages
they typed to Claude Code. Their own Claude Code writes it: it reads the messages in parts into **notes** (a rule
with the exact words that prove it), then joins all notes into numbered lines and checks each note against them.
The page and its notes are one file in the global store, not memories: recall never returns them and they do not fade.
`hippo session-rules` prints the first 2,200 tokens of the page before the user rules.
A line can hold a **Check**.
_Avoid_: rules file, profile, summary

**Prompt recall**:
The per-prompt hook's search for memories that match the prompt. The overlap gate admits a memory that
shares words with it, and `rankBm25`, the word ranker of `hippo recall`, orders those rows. With the local
model on disk and vectors stored, the CLI hook adds the nearest memories and picks all of them by meaning.
`pinnedInject.promptRecallMaxItems` cuts the list. The first row too long for the room left prints its end
only, after `[start cut]`. The rows print under `## Prompt-Relevant Memory`.
_Avoid_: prompt search, smart recall, backfill (the recent-N list is the other backfill)

**Prompt-recall share**:
The part of the hook's token budget that pins cannot spend, `pinnedInject.promptRecallShare`
(default 0.25). Only prompt recall spends it, so a store with many pins still shows its matched
memories. It reads 0 when prompt recall is off.
_Avoid_: reserve, recall quota

**Registered workspace**:
A folder listed in `workspaces.json` under the global root. `hippo init` lists it, the daily runner
sleeps it and drops it once its folder is gone, and the prompt hook server answers only for listed
folders.
_Avoid_: project (for the listing)

### Guards

**Guard**:
A small check, made from one **User correction**, that hippo runs over the work of each turn. It is a
file next to the global store, not a **Lesson** or any other row, and it belongs to one Claude Code memory note.
_Avoid_: rule, lint, hook

**Check**:
A test in a fixed form for one line of the **Rule page**, written by the model call of `hippo rules build`
and kept on that line. It is data: hippo reads it and matches its patterns over the work of a turn, and no
code of the model runs. A **Guard** is code for a memory note; a check belongs to a line and goes with it.
_Avoid_: guard, rule, lint

**Alarm**:
A **Guard** returned one message or more for a turn. It says the **User correction** may be broken,
not that it is.
_Avoid_: violation, failure, hit

**Question**:
hippo stops the end of a turn once and asks the agent whether one **Alarm**, or one match of a
**Check**, is a real break of what the user said.
_Avoid_: block, warning, verdict

**Request**:
hippo stops the end of a turn once and asks the agent to write a **Guard** for a new or edited note
that holds a **User correction**.
_Avoid_: prompt, nudge

### Record status

**Status transition**:
A record's move from one status to the next, which names the statuses it may leave. A record in any
other status stays as it is and the caller is told nothing moved. The store refuses a status
outside the record's list.
_Avoid_: state change, status flip, status update

### Removal

**Forget a person**:
One `hippo forget --person` over all store folders: the notes that name the person go whole, and
the records that stay lose the name. Only a person at a terminal can do it.
_Avoid_: anonymize, erase, purge a user

**Undo file**:
What one store's delete of a person changed, written before the delete is final and kept 7 days in
`undo/` under the global store. It holds the name. `hippo forget --undo` reads it and deletes it.
_Avoid_: backup, snapshot, trash

### Support

**Support bundle**:
The JSON file `hippo support-bundle` writes for a support ticket: versions, doctor checks, config
with secret fields redacted, store counts and log file names. It never holds memory text, except
in the log lines `--include-logs` adds, which can quote it.
_Avoid_: diagnostics dump, debug archive (it is one JSON file)

**Supported line**:
A minor version (`x.y`) promoted to the `stable` npm tag. It gets security and data-loss fixes as
patch releases for 12 months from that promotion, even after `stable` moves on.
_Avoid_: LTS

### Process boundaries

**Served write**:
A `remember`, `forget`, `archive` or `promote` the CLI sends to the `hippo serve` that answers for the store, instead of writing the store itself.
_Avoid_: remote write, proxied write

**Possibly delivered**:
The state of a served write whose request may have reached the server: the CLI never replays it on the local store and tells the user it may already have been applied. Every error the CLI does not know is possibly delivered; only a server answer or a request that was never built is not.
_Avoid_: ambiguous write, unknown failure

**Give-up line**:
The one line a session worker writes to the session log when it stops after five idle rounds with a request still queued: the queued file, the request kind and the last take error. The request stays queued for the next worker.
_Avoid_: timeout line, abandon message
