# Default recall reads the scopes a key is granted

Date: 2026-11-30
Status: accepted
Links: ROADMAP.md EI2; docs/recall-surface-differences.md D19; CONTEXT.md "Access"

## Context
A member key with a grant on a restricted scope read that scope only when the call named it.
With no scope named, every caller got the default deny, so a grant opened nothing for the
common call. Backlog row 5 asks that a member with a grant and no named scope recalls rows
from the granted scope and none from an ungranted one.

## Constraints and evidence
- The named-scope check is `assertScopeRequestAllowed`. Drill-down by id already admits grants.
- Recall filters in SQL before the LIMIT and again in JS. A granted row that SQL denies never
  reaches the JS filter, so the two halves must widen together.
- Rows stay inside the caller's tenant. On a shared store, MCP also stays inside the caller's
  project, plus user-global rows; HTTP `GET /v1/memories` takes no project (D18).
- Core has no cap on the grants stored for a key, so the list can be any length.
- The scope boost reads tags, not the envelope scope column, so no boost follows a grant.

## Decision
- One function, `recallGrantsOf(actor)`, returns the restricted, non-personal grants of a
  member or viewer, without repeats. It returns nothing for an admin and for a caller with no
  grants. A read with no scope named admits unrestricted rows, the caller's own personal scope
  and these grants.
- The list travels as `grants` beside `ownScope`, into the default-deny `RecallScopeFilter`.
  SQL has one arm in `scopeAdmitSql`: an exact match on one bound JSON list, never a personal
  scope, inside the parentheses that the tenant and project clauses wrap. The JS twin is
  `scopeGranted` in `passesScopeFilterForRecall`. A parity test holds the two equal.
- A grant on a quarantine bucket (`quarantine:private:*`) enters default recall like any other
  restricted grant.
- An admin keeps the default deny when it names no scope. A key with no grants, and the
  server's local key, run the same SQL text and params as before. A named scope stays exact. A
  personal scope is never granted. The CLI additive mode takes no grants.
- Ranking does not change. Granted rows enter the same ORDER BY and may take window places from
  lower-scored rows.
- A store adapter that ignores `grants` returns no granted row, so it fails closed.
- Slice 1 widens HTTP `GET /v1/memories` and MCP `hippo_recall`. Context, assemble and the
  prompt hook follow in a second slice, each with its own store read.

## Alternatives considered
- Filter in JS only: SQL denies granted rows before the LIMIT, so they never arrive.
- Filter in SQL only: the pool and window filters in JS would drop the rows again, and the JS
  twin is the check that catches a SQL slip.
- A fourth `RecallScopeFilter` mode: every switch on `mode` would need a case, where an optional
  field leaves an older reader closed.
- One `?` per grant: each count is a new statement text, the statement cache churns and SQLite
  caps bound variables. One bound JSON text keeps one statement for any count.
- A temp table of grants: it writes on the reader connection, adds a round trip and leaves state
  on the connection.

## Consequences
- A new read of the memories table that takes a default-deny filter must pass the grants
  through, or it stays closed for granted keys.
- A key that holds many grants binds one JSON text of at most the grant count times the scope
  length, once per statement arm.

## Reconsider when
- An admin key that holds a grant should widen its default recall.
- Another store adapter ships and needs the arm in its own query language.
