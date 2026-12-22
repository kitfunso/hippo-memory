# The write gate can name the scope an open note lands in

Date: 2026-12-22
Status: accepted
Links: `src/api/project-write-gate.ts`; `docs/decisions/2026-11-21-project-write-gate.md`; `docs/decisions/2026-11-24-project-write-gate-existing-rows.md`; `docs/decisions/2026-12-22-capture-scope.md`
Replaces: "Any answer but null refuses" in the 2026-11-21 record, and "`ProjectWriteCall` gains no field" in the 2026-11-24 record.

## Context

An add-on can refuse a write under a project, but it cannot say who reads an admitted note. A note with no scope is readable by each user of a shared store, also when its project belongs to one team.

## Decision

- `projectWriteGate` may answer `{ scope }`. The write runs, and an open note lands in that scope. A restricted scope that the caller names stays, and a personal note stays.
- The caller's own scope passes its checks before the gate's scope can replace it, so a reserved scope is refused as before.
- No answer of the gate makes a row readable by more people. The scope must be one a grant accepts, and not a quarantine scope or `unknown:legacy`. Else the write answers 500, because the fault is the server's.
- A write to a saved row runs on a scope answer. Only a supersede writes new text: on an open row, the new text takes the scope, and the old row keeps its own.
- A caller who cannot read the gate's scope gets 403, from a remember and from a supersede.
- The gate gets `aliases` for a new note, so an add-on can match a project that changed its name.
- A read of the gate's scope asks no question in `hippo_remember`, because an open note lands there.

## Alternatives considered

- A second serve option that answers the scope: two calls for one question, and the two can disagree.
- A core table that binds projects to scopes: the add-on owns that binding, as the first gate record says.
- Refuse an open write and name the scope in the text: each agent then sends the write twice.

## Consequences

- A gate that answers null or a string changes nothing.
- `ProjectWriteCall` has a new field, so code that builds a call by hand must set `aliases`. Code that wraps a `ProjectWriteGate` must accept the wider answer.
- `admitProjectWrite` returns the scope.
- For a call with no scope, `hippo_remember` asks the gate twice: the first answer decides whether to ask for a scope, and the second decides where the note lands.
- A remember answer names the scope of each note that took a restricted one, with or without a gate.

## Reconsider when

- One project needs two team scopes.
