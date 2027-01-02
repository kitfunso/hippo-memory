# hippo changes the rule page by itself after a chat

Date: 2027-01-02
Status: accepted
Links: `src/surface/cli/rules-auto.ts`; `src/domain/rule-page/change.ts`; `src/domain/rule-page/build.ts`; `src/base/util/typed-words.ts`; `src/surface/capture/session-worker.ts`; `src/surface/cli/session-rules.ts`; `docs/decisions/2026-12-31-one-rule-page-for-each-project.md`; `docs/decisions/2026-12-25-rule-page.md`

## Context

A person got a rule page only when they typed `hippo rules build`. A page that nobody refreshes misses the rules of the last weeks.

## Constraints and evidence

- The 25 December record refused a build at session end, because it would spend the user's plan with no command from them. So hippo tells the person one time before the first call, and one command ends it.
- A typed build reads a month of messages and joins all notes. That is too much for each chat. One small question about the new messages costs about 0.25 cents at the prices of the API, computed from the sizes of the calls.
- In one week of one heavy user, 251 typed messages would have made 91 such calls.
- Claude Code tells the model the account's mail address and the working folder. A model can write them into a line, so hippo's own code checks each line after the answer. The check threw away 0 of 34 page lines and 0 of 35 rules of notes that a model wrote from made-up chats.

## Decision

- After a reply, when the oldest unread chat has waited 10 minutes, and at the end of a chat, hippo asks one question: how do these messages change the page of this project? At most 20 messages go in one call. The answer is a list of changes. Each change gives the user's exact words that prove it, and code drops a change whose words are not in the messages.
- The run and the typed build both go through `buildPages()` and `buildRulePage()`. So keys are masked in one place, and no call holds the words of two projects.
- A chat that waits leaves a small file, `<session id>.unread`, beside the other files of the chat. It is the timer, the hand-over to the one run at a time, and the second try after a stop. A search by time would be about 25 lines smaller, but each run would open every chat that changed, of every window.
- The times of the messages that a run has read stand in `rule-pages.json`, in the same write as the lines. So a run that stops at any moment loses no message and applies none twice.
- A run makes each change on the file as it is on disk at that moment, under the lock. A typed command that came between is kept. When a line that the answer names has other words now, hippo saves nothing of this answer, and a later run asks again with the new page.
- Before each call hippo asks again: is automatic still on, are fewer than 300 calls made today, is no API key set, and does a Claude plan pay? The question who pays and the call read the same settings. A call of a run stops after 2 minutes.
- On by default for Pro, Max and Team. `hippo init`, `hippo setup` or the end of a chat finds the plan, the next chat start tells the person one time, and only messages after that are read. For Enterprise, and for a login that names no plan, Claude asks the person one time. With an API key, a Console login, Bedrock, Vertex or no login it never runs. A chat that a key, Bedrock or Vertex pays for leaves no mark, so no later run on a plan reads it.
- The VS Code panel and the desktop app draw no line of a hook (read in extension 2.1.337 and desktop 1.46388). So there Claude says the line, as the first line of its reply.
- No build reads a private chat, or a chat typed while saving was off or under another tenant. The worker marks such a chat (`<session id>.private`, `<session id>.unsaved`), and `typedHistory()` passes over marked files. The settings of today cannot say what they were when a word was typed.
- When an older hippo made the page, the first run does one full build of the last 30 days, and the line at the chat start says so. A chat file can hold months, so the build starts at the day 30 days ago. It tries one time a day until that build has ended.
- `hippo forget --person` sets the time up to which messages count as read to now, for typed builds and for runs. So no later build brings the name back from an older message, unless the person runs `hippo rules forget` and then a typed build.
- When a line of the model holds a mail address, a home folder, a path, a name or a number that the person did not type, the person's own words stand in its place. Without this, "10min" that became "10 minutes" would lose the rule for good, because its message counts as read.
- Claude's prompt cache is off for these calls. Each call is a new question, so the cache would be paid for and not read.

## Alternatives considered

- A full build after each chat: about a dollar each time for a heavy user.
- Changes without the exact words as a proof: code could not find a wrong change.
- Leave out the chats that the answer calls private. The answer holds that list, and the page does not use it, because no test has shown that it is right often enough.
- One lock for the chat's save and the run: the save of the next reply would wait for a model.

## Consequences

- hippo spends a small part of the user's plan with no command for each call.
- A run joins no lines. Two lines that say nearly the same stay until `hippo rules build`. A typed build after runs reads their messages again and joins the double notes.
- A chat whose terminal closes in the middle of a reply is read when it goes on, or by `hippo rules build`.
- A rule in a slash command or in a pasted block is not read.
- A chat that starts in the seconds before a call ends gets the page without that rule.
- A plan with paid extra usage can pay for calls after its limit.
- A run does not change a page that stands under an earlier id of the project.
- Only Claude Code chats are read.
- A chat that was private or unsaved at one moment is left out whole, also its other messages.
- hippo has no mark of chats from before 3.48.0, so the first build after an update can read a chat that was typed while saving was off in the last 30 days.
- A name as the first word of a sentence passes the check of typed words, because each sentence starts with a capital letter. A German noun that the person did not type counts as a name.
- When Claude Code gives no answer for a message each time, each run stops there and the next one tries that message again. The pages of all projects then wait, until the message is 30 days old. `hippo rules` shows the cause.
- Of two messages with the very same time, the second can count as read when they come in two runs.
- A typed build after runs reads the message of a line again that `hippo rules drop` took off. The list of dropped lines keeps the line away, but not one in other words.

## Reconsider when

- Claude Code gives hooks a page of its own, or a cheaper way to ask one question.
- Users report lines that no message proves, or rules that did not reach the page.
