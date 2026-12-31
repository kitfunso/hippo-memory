# A chat leaves its handoff at each reply, and a new chat learns of it once

Date: 2026-12-31
Status: accepted
Links: `src/api/session-end.ts`; `src/api/context/handoff-line.ts`; `tests/capture/handoff-each-reply.process.test.ts`; replaces a part of `2026-12-30-save-after-each-reply.md` and of `2026-11-01-hook-drops-other-session-handoff.md`

## Context

A person stops a half-done task in Claude Code, opens Codex in the same folder and types "go on", or the other way round. Measured on hippo 3.46.0: 3 of 6 real runs finished with the person's limit kept. A clean end gave 2 of 2, a closed terminal 0 of 2 and a first chat that was still open 1 of 2.

Three causes:

- A handoff was written at a clean end only.
- The prompt hook printed nothing about the handoff of another chat.
- The handoff kept the newest 2,000 characters, so the first message fell off in 10 of 10 played chats. The task and the limit stand there.

## Decision

- The save at the end of each reply also writes the handoff, from the whole chat, and rewrites it in place. It replaces "no handoff" in the 30 December record. A failure is still the only thing it logs. The git state is read at each reply in the worker, 4 seconds at most. A chat that a program drives, a shared store and `capture.userMessages: false` get nothing at a reply's end.
- A reply save reads the transcript only, never a task snapshot: a copy of a snapshot has no transcript mark, so no later save could replace it. A snapshot saved by hand still wins at a clean end, also over a newer handoff that a reply read.
- Beside another chat's compaction snapshot, a pointer names the newest unfinished handoff, not the one of the compacted chat. An older compacted chat that never ended took the one line of every new chat.
- The words after a skill or custom command in Claude Code count as typed, for the handoff and its privacy check. Capture and the digest do not read them.
- A chat never gets back the handoff that hippo read from its own transcript. One written by hand still prints. JSON stays whole.
- The prompt hook of Claude Code and Codex prints the pointer line for another chat's handoff, once for each chat, and only while the chat has no handoff of its own. It replaces "no pointer" in the 1 November record. That record dropped the line for its cost: about 50 tokens on every prompt. Now a chat pays it once, so a chat of one prompt pays it again.
- The summary holds the typed messages first, up to 1,000 characters, and always the first and the newest one.
- A chat in which a typed message asks for privacy gets no handoff from its transcript, and loses the ones it had. A limit about code, such as "do not add a public method", is not such a wish. "public" or "shared" stays a wish after `anywhere`, `somewhere` or `nowhere`, and "public" after `in` or `the`, when a word such as `until` or `because` follows.

## Consequences

- A chat that dies in the middle of a reply loses that reply.
- A folder with no store of its own has no handoff.
- The HTTP prompt hook of Claude Code does not print the line.
- "Once" rests on the token ledger. When that write fails, the line can come a second time.
- `hippo_context` through MCP gives no session id, so it can print the chat's own handoff. It prints another chat's whole, not as one line.
- A third chat after "go on" sees the handoff of the second chat. Its first message is "go on", not the first person's limit.
- Words such as "mark them private" about code also stop the handoff of that chat.
- A limit about code can read as a wish and cost the handoff: "public" as the last word of a sentence or before "and" or "or", and "to the public until ...".
- Some wishes still leave a handoff: those that name a place ("the shared folder", "the public Slack", "the public repo", "the public site"), "to public until I say", "in public without asking" and "anywhere public as ...".
- A snapshot saved by hand that is still active at a clean end becomes the handoff, as before. A resumed chat cannot change that row at a later reply.
- A privacy wish typed in a reply that never ends leaves the handoff of the replies before it.
- A correction can fall outside the newest messages that fit in 1,000 characters.
- When the typed messages together pass 1,000 characters, the first one keeps 500, and more when the others leave room. A limit after that is cut. A clean end before this change kept it when it was the only message.
- The privacy words are those of the rest of hippo, so plain wishes such as "this chat is private", "keep our chat private", "do not save this chat" or "forget this chat" are not read. The rule fails to the private side too: "just for my understanding", "do not repeat this query for each row" or "do not send mail to the team" costs a chat its handoff.
- Only the newest 64 MB of a transcript are read. In a larger chat the first message, its limit and an early privacy wish are not seen.
- The task snapshot that a compaction saved for a private chat stays, and a new chat is still pointed to it.
- A private chat has no handoff of its own, so the one line can reach it at a later prompt.
- A handoff made with `hippo handoff create` is not rewritten by later replies of that chat.
- A program's chat that ends after the person's last reply is the newest, so a new chat is told of it and not of the person's.
- A note removed with `hippo forget --archive` stays in the handoff of its chat.
- A skill command with no words after it is not a typed message, so that chat has no handoff until the person types.
- "public/index.html" and "shared.ts" at the end of a limit read as a privacy wish.
- After `hippo session complete --outcome success`, a later task in the same chat keeps that outcome, so no new chat is told of it.
- The task snapshot that a compaction saves does not read the words after a skill command, as before.
- A session end that a program sends with its own state does not check the privacy words.
- A custom Sessions store must act on the `reply` field of a session end and on the clear kind `handoff`.

## Reconsider when

- Real runs still lose the limit, or users report the line as noise.
