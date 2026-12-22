# A saved note keeps the restricted scope of what the session read

Date: 2026-12-22
Status: accepted
Links: `src/db/migrations/v70.ts`; `src/api/private-reads.ts`; `src/store/sqlite/sessions/private-reads.ts`

## Context

On a shared store, hippo saves notes, handoffs and snapshots from a session by itself. Each saved text is new wording of what the session saw, which can include a restricted row, so the text needs a scope too. Most reads carry no session id.

## Decision

A saved note keeps the restricted scope of what the session read. Migration v70 adds `private_reads`: one row for each tenant, person and restricted scope, with the last time that person was shown it. A save asks for the scopes read since the session started. None gives an open note, one that the person can still read gives that scope, and anything else saves nothing. The person's own personal scope does not count. A store that cannot answer saves nothing by itself. There `hippo_remember` asks each person who can read a restricted note.

## Alternatives considered

- A record for each session: most reads carry no session id.
- The recall traces as the evidence: a trace write is best effort, so a lost trace loses the rule.
- Save nothing after a restricted read: the team loses each lesson.
- Compare the note's text with the rows: it misses a reworded text.

## Consequences

- A read in one open window counts for the person's other windows.
- A note that a person saves in a restricted scope, or replaces there, counts as a read of it: the session holds that text too.
- A session that read two restricted scopes saves no note.
- After the first record, an older binary refuses the store.
- A hook that runs on the server's own store folder, and not through the server, saves with no scope.

## Reconsider when

- Prompts show granted rows.
- Reads carry a session id.
