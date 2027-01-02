# A deleted note leaves keyed marks, and only the saves from a chat ask about them

Date: 2026-12-30
Status: accepted
Links: `src/base/records/forgotten-value.ts`; `src/store/sqlite/review/forgotten.ts`; `src/db/migrations/v73.ts`; `src/api/memories/forget-copies.ts`; MEMORY_ENVELOPE.md "Forgotten marks"

## Context

A person deletes a note while its chat is still open, or before the chat goes on. The end of the chat reads the whole chat file and saves the same fact again. `hippo reject` stopped only the exact text, and the chat save stores a cut form of it.

## Constraints and evidence

- On version 3.43.0 the note came back in 4 of 4 flows on the command line: forget, reject, forget after a first end of the chat, and forget in an open chat.
- The chat file is the one copy that a person cannot clean. Every other way in reads a copy that still stands somewhere, or a new event.
- The deleted text can be a secret, so a delete must leave no text and no plain hash of it. A rejected value already has its digest in `rejected_values`.
- What the person says after the delete is their newest word, so it must be saved.

## Decision

- Each delete by a person leaves keyed marks of the words of the note and of each of its sentences, in the transaction of the delete.
- The three saves from a chat ask whether a text holds marked words and was said before the delete. A text with no time of its own (a reply, a chat summary, the digest) counts as said when its chat began. `hippo remember`, an edit, an import and a sync never ask. Since 2026-12-31 the import of a chat start asks ([record](2026-12-31-chat-start-reads-pulled-rules.md)).
- A mark counts in its own tenant, scope and project. The marks of `hippo reject` count in every project, as its tombstone does.
- Open scope names share marks and copies. A private or restricted note matches only its own scope.
- One `hippo forget` also removes chat copies the caller may change. It names readable rows that still hold the words and warns when the search fails.

## Alternatives considered

- Guard every write. An import that asked could take a live line of an agent's own file out of recall.
- Compare the text that the extractor makes. The extractor finds nothing in some messages, and the typed message then comes back.
- Keep the deleted text in a list. It would hold the secret that the person deleted.
- A plain hash. Anyone with the table could test a guess without the key.

## Consequences

- Other words for the same thing are not found.
- A message said before the delete stays out whole when it holds a deleted sentence, also when it says one more fact.
- An agent whose chat file has no times saves no new text with the deleted words either; `hippo remember` does. The same holds for a summary that a busy store left for the next sleep, and for a caller that sends no `chatStartedAt`.
- In a chat that was open at the delete, a reply or a summary item that holds a deleted sentence stays out, also when it says one more fact. A chat with no message yet counts from its first message when its file has no opening time.
- A delete in the few milliseconds in which the digest of an ended chat is written can miss that digest.
- An older hippo on the same store does not know the marks.
- On a shared store, the delete of a typed rule counts in its repository. The delete of a note with no repository counts for every project of that store.
- Upper and lower case and a slash at the end of a path do not count: `ls -A` and `ls -a` are one text. A label needs a space after its colon. An underscore or a star at the edge of a word does not count either: `_id` and `id`, `*.env` and `.env` are one text.
- A chat copy that has faded into the dormant store is neither removed nor named.
- The marks stay in their store: an export carries none, so a chat file that moves to a new store brings the note back.
- `hippo reject` still removes only rows with the same text. A chat copy that differs by a full stop stays; `hippo forget` removes it.
- A delete with many marks costs time once, beside the chat: 200 messages of 250 words after 20 deletes took 16.6 s instead of 1.6 s.
- The record of a chat summary with more than ten items can keep a deleted sentence. No note is made from it.
- A second store needs the table, the question and the delete of the marks by root.

## Reconsider when

- Chat files of all agents carry times, so the text with no time needs no rule.
- A count shows that people often meet the same fact in other words after a delete.
