# A saved note keeps the restricted scope of what the session read

Date: 2026-12-22
Status: accepted
Links: `src/db/migrations/v70.ts`; `src/api/private-reads.ts`; `src/store/sqlite/sessions/private-reads.ts`
Replaces: "never ask the gate", said of the five capture functions in `docs/decisions/2026-11-21-project-write-gate.md`.

## Context

On a shared store, hippo saves notes, handoffs and snapshots from a session by itself. Each saved text is new wording of what the session saw, which can include a restricted row, so the text needs a scope too. Most reads carry no session id.

## Decision

A saved note keeps the restricted scope of what the session read. Migration v70 adds `private_reads`: one row for each tenant, person and restricted scope, with the last time that person was shown it. A save asks for the scopes read since the session started. None gives an open note, one that the person can still read gives that scope, and anything else saves nothing. The person's own personal scope does not count, since most sessions of that person show such a note. A store that cannot answer saves nothing by itself. There `hippo_remember` asks each person who can read a restricted note.

A request can name its client window (`x-hippo-window`) or, without one, its session (`x-hippo-session`). A read in a window that a session has bound counts for that window, and a read by session id counts for each window the session ran in. Any other read counts for each window of the person. `X-Hippo-Session` is not read on `/mcp`, where a read with no window counts for each window. These rows go in `private_reads` under a longer owner text, so there is no migration.

The person's own notes are recorded one by one: the row's scope text is the personal scope, a line feed and the memory id. The saves at session end, after a compact and after a failed command compare each item with the text of those notes (`src/api/personal-items.ts`). An item that shares two content words, and 40% of those of the shorter text, goes to the personal scope. The other items go where the rule above puts them. When one of the notes is gone or cannot be read, each item of that save goes to the personal scope.

An automatic capture also asks the project write gate. The scope the gate names counts as one the session read.

An add-on prompt and a context read ask the same gate. They show the team rows and record that scope, also with no row to show. A `hippo_context` call that names one scope asks nothing and records only what it shows. A request that names its window skips the write while that window's mark is under 10 minutes old. A request with no window always writes. The server's own prompt hook asks no gate: a mark under its key protects no later save of the person.

## Alternatives considered

- A record for each session: most reads carry no session id.
- The recall traces as the evidence: a trace write is best effort, so a lost trace loses the rule.
- Save nothing after a restricted read: the team loses each lesson.
- Compare the note's text with the rows: it misses a text told in all other words. Only the person's own notes use it, where one scope for the whole session would keep most lessons from the team.

## Consequences

- A read with no known window counts for each of the person's windows.
- An automatic note of a session that ran in two windows counts the reads of both. `hippo_remember` with no scope counts those of its own window only.
- A capture request with no window header, after a failed bind of a window, can miss a read in that window and stays open.
- A project mapped to a team scope saves its automatic notes there, and a session that also read another restricted scope saves nothing.
- A note that a person saves in a restricted scope, or replaces there, counts as a read of it: the session holds that text too.
- A session that read two restricted scopes saves no note.
- An item is compared with each whole note, and with each sentence of 3 words or more, so project news beside one sentence of a long note does not carry it to the team.
- A handoff or snapshot that is shown records the person's own notes that its session held, for the session that now reads it.
- An item on the subject of a personal note can stay personal by chance: 1% of unrelated items for a session with 5 short notes, and 15% with 20 long ones.
- After the first record, an older binary refuses the store. After the first window record, so does a binary that does not know windows.
- Window records older than 90 days go when a session first binds a window.
- A hook that runs on the server's own store folder, and not through the server, saves with no scope.

## Reconsider when

- Most reads come with no window and no session id.
