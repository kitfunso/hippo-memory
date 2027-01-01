# hippo saves what the person typed when a reply ends

Date: 2026-12-30
Status: accepted
Superseded in part: a reply save now writes the handoff too (`2026-12-31-handoff-after-each-reply.md`).
Links: `src/base/session/capture-contract.ts` (`closeOf`); `src/surface/capture/session-worker.ts` (`turnsToSave`); `docs/ARCHITECTURE.md`, The save after each reply

## Context

hippo saved a Claude Code, Codex or Copilot CLI chat at its end only. A chat that died took its decisions with it, and another chat could not read them while the first one ran.

## Constraints and evidence

- The person must not wait for a save. Claude Code and Codex can run a hook with `async`; the Copilot CLI cannot, so its hook starts a worker and ends.
- After a normal end the store must hold the same notes, with the same kinds, as with an end save alone.
- An end sleeps before it captures. A sleep can merge a note, and the check for held texts then misses it.
- Codex already saves around a compaction, under the same session id.

## Decision

Each agent's "reply ended" hook runs `hippo session-end --turn --runtime <agent>`. For these three agents it saves the typed words alone: no sleep, digest, handoff or model call. The cursor keeps two places, one for all turns and one for typed turns. The end reads the typed turns after the cursor and all turns of the agent. The prompt hook leaves out the unpinned notes of its own chat.

## Alternatives considered

- The whole close after each reply, as in VS Code. The agent's working notes look like rules, and give about twice as many notes.
- One place in the cursor. A reply save would then make the save before a Codex compaction skip the words of the agent.
- A save when the prompt is sent. It also covers a chat that dies in the middle of a reply, but it needs its own plan.

## Consequences

- A chat that dies in the middle of a reply loses the message of that reply. So does Esc followed by a hard close.
- After a compaction, an unpinned decision does not come back into its own chat by itself. In Codex it did before, since the save before a compaction already kept it. `hippo recall` and every other chat find it.
- The end's sleep runs before its capture, so it can already merge two like decisions of the chat that ends. Before, the next sleep did that. The two notes stay and fade sooner; only the merged row comes earlier. In the same way that sleep can already copy a rule of the chat to the global store.
- A merged row carries the chat of its parts when all come from one chat, so that chat does not get it back. A row merged from two chats carries none, and each can get its own words in it.
- An end that waits behind a reply save runs in that save's worker, one step below normal priority.

## Reconsider when

- Copilot gets an `async` field for `agentStop`, or Codex's own `SessionEnd` hook proves good enough to replace the wrapper.
