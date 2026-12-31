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
- A chat never gets back the handoff that hippo read from its own transcript. One written by hand still prints. JSON stays whole.
- The prompt hook of Claude Code and Codex prints the pointer line for another chat's handoff, once for each chat, and only while the chat has no handoff of its own. It replaces "no pointer" in the 1 November record. That record dropped the line for its cost: about 50 tokens on every prompt. Now a chat pays it once, so a chat of one prompt pays it again.
- The summary holds the typed messages first, up to 1,000 characters, and always the first and the newest one.
- A chat in which a typed message asks for privacy gets no handoff from its transcript, and loses the ones it had. A limit about code, such as "do not add a public method", is not such a wish.

## Consequences

- A chat that dies in the middle of a reply loses that reply.
- A folder with no store of its own has no handoff.
- The HTTP prompt hook of Claude Code does not print the line.
- "Once" rests on the token ledger. When that write fails, the line can come a second time.
- `hippo_context` through MCP gives no session id, so it can print the chat's own handoff.
- A third chat after "go on" sees the handoff of the second chat. Its first message is "go on", not the first person's limit.
- Words such as "mark them private" about code also stop the handoff of that chat.

## Reconsider when

- Real runs still lose the limit, or users report the line as noise.
