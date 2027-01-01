# A small model names the old note, and hippo closes it

Date: 2026-12-31
Status: accepted
Links: `src/api/sleep/close-old.ts`; `src/base/scope/may-close.ts`; `src/store/sqlite/maintenance/close-old-note.ts`; `tests/api/sleep-closes-old-notes.process.test.ts`

## Context

A newer note often says how a thing is now. The older note stays in recall, and a search can rank it first. `smallModel.sortPairs` reports such pairs and changes nothing.

## Constraints and evidence

- On the code before this change, with `closeOldNote` set and a scripted model server, a sleep sent no request and `hippo recall` still ranked the old note first (0.322 against 0.142).
- A wrong answer of a model must be something a person can take back, with no text lost.
- The step must cost nothing when the switch is off.

## Decision

With `smallModel.closeOldNote` on (off by default), a sleep asks a small model which stored notes a new note makes untrue. Hippo closes each named note that its rules allow, as `hippo supersede` would, without changing the text of any note. `hippo supersede --undo <old id>` opens it again and leaves the newer note alone.

Hippo never closes a pinned note, a person's rule, an imported or kept note, a note of another writer, scope, project or tenant, a personal note, a note with a lead-in, or a note that a decision or another object rests on. It never closes one pair twice.

A merged memory quotes its sources, so the close also cuts the old text out of each merged memory that holds it, in the same transaction and with the rewrite that a removal uses. A pinned merged memory, one in a person's words, one that backs an object, one held for review and one that `hippo refine` rewrote are not touched by the close. Each cut merge gives the old note back the life the merge had taken from it. Running the step before consolidation was tried and dropped: the duplicate pass skips a closed note, so a second copy of it stayed live and was merged.

## Alternatives considered

- Report only, as `sortPairs` does. The old note keeps coming back in recall.
- Delete the old note. A wrong answer could then not be taken back.
- Ask a person first. Nobody reads a queue at the end of a chat.

## Consequences

- A wrong answer hides a true note until someone runs the undo. The sleep print and the next session name the command.
- The bar on the real model is not met. It closed 9 true notes where at most 2 are allowed, mostly by taking a one-time exception or an addition for a change. Right answers rose from 24 to 32 of 40, and all 57 closes came back.
- After the audit log is pruned, or the store is rebuilt from files, a close cannot be undone and can be made again.
- The undo prints the share command and shares nothing itself. A pinned or promoted copy in the global store stays.
- If the newer note is forgotten or fades, the old note stays closed.
- A later note can close a note that was opened by an undo.
- Facts read out of a closed note still show in recall and context, marked stale, as after `hippo supersede`.
- A fact of the old note that changed after the close stays marked.
- An undo does not bring back a merged memory that was rewritten because its source was closed. The audit log shows that rewrite as `forget`, `merged from a removed memory`.
- A merged memory that is pinned, in a person's words, behind an object or held for review keeps the closed text. One that `hippo refine` rewrote keeps it until the next sleep's check on merged memories, as after `hippo supersede`. That check does not give the old note back the life its merge took.
- Shared copies of the old note's facts and merged memories go too. The share line names only the old note.
- With `sortPairs` also on, the pair rows of a closed note are removed and do not come back.
- A sleep that is killed after a close and before its print leaves a close that only `hippo audit list --op supersede` shows.
- A sleep through the server reports closes only in its reply. The automatic sleeps of `hippo serve` and `hippo mcp` skip this step.
- The next-session sentence shows only where session start reads the default sleep log. The Codex wrapper reads only its own.
- The sentence counts what sleeps closed. That includes a close already undone, and a close of another tenant, which needs `HIPPO_TENANT` to list or undo.
- With both `smallModel` switches on, the end of a session can take 8 minutes more.
- Every rule that a person typed since the last sleep is asked about, past the newest 20 notes too. Its ten stored notes start with older typed rules, which this step never closes, so a closable note can miss its place.
- OpenCode reads the log at session start without showing it, so no sentence shows there.
- An old note that faded and that a sleep then deleted cannot be opened again.

## Reconsider when

- Users undo more than a few closes, or the model that answers changes.
