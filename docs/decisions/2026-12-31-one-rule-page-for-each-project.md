# One rule page for each project

Date: 2026-12-31
Status: accepted
Links: `src/domain/rule-page/book.ts`; `src/infra/rule-page-file.ts`; `src/surface/cli/rules.ts`; `src/surface/cli/session-rules.ts`; `src/base/scope/read-admission.ts`; `docs/decisions/2026-12-25-rule-page.md`

## Context

hippo kept one rule page for all projects. A chat in the home folder, or in a folder with no project, got the rules of each project. A line with no project name showed in every project. One join call read the messages of all projects.

## Constraints and evidence

- A rule can hold facts of one client or one repo. It must not reach another one.
- A list of words cannot tell which rules are for all projects. On 24 users that it had not seen, it found 59 of 100 such rules, and one rule of one project showed in another.
- The builder and its prompts passed their test. They stay as they are.
- In a test of 72 saved pages, 435 of 437 lines stayed when the page came apart by project, and 2 waited for a build. The test put a note of no project on the page of home. Without that note fewer lines stay, and this was not measured.
- 72 of the 168 rules of the test users were for all projects.

## Decision

- A line shows only in the project where the person typed its rule, and in the worktrees of that project. Home and folders with no project share one page, and it shows only there.
- `rule-page.json` is version 2: one page for each project id, the next line number, the read time of typed builds, and from an older page its dropped lines, its read time and a count of the lines that are on no page. An older hippo cannot read it and does not write over it.
- A typed build runs the builder one time for each project, with the messages of that project only. A stop keeps the finished pages. The read time moves when each project is read.
- Line numbers are unique over all pages, so `hippo rules drop <n>` needs no project name. A line keeps its number only while its words stay the same.
- The page of an older hippo comes apart by the project of its notes. A line stays only when all its notes are of one named project. Notes of a named project stay, and the next build makes their rules again.
- A deleted folder has no page, because no chat could show it. A note of a deleted folder on an older page goes. A build leaves out a gone folder that lies in no project, and counts it. `hippo rules build --deleted-folders` stays accepted, says so and reads nothing. This replaces the points of the 25 December record about deleted folders.
- A note of no project goes, because the old file does not say if it was typed at home or in two projects. The next build then reads the last 30 days again.
- When a line of the old page is on no new page, or showed in every project, session start asks for a build until a typed build ends. It counts the lines that are on no page.
- Before the first write over an old page, hippo copies it to `backups/rule-page-1.json` in the global store. If the copy fails, nothing is written. `hippo rules forget` deletes the copy.
- `hippo forget --person` cuts the name from an old page before that copy, and deletes an earlier copy that names the person.
- `hippo forget --person` ends the second reading: the old read mark counts again, so a later build reads no message that an earlier build read. Claude Code's own session files stay.
- The dropped lines of the old page name no project. hippo keeps them beside the pages and puts them in no prompt. A new line with the same letters stays off, unless a later note states it again.
- In a chat with no project, the prompt hook leaves out a saved typed rule that carries a project.

## Alternatives considered

- One page for all, with a list of words that finds "for all projects". It failed the test above.
- A note of no project goes to the page of home. It can be a rule that was typed in two projects, so this is a guess.
- `hippo rules build --deleted-folders` makes pages for deleted folders. With one page for each project such a page shows in no chat, and its read marks and labels made the move from an old page hard to get right.

## Consequences

- A rule for all projects shows only where the person typed it, until they type it in the other project.
- A person with a page of an older hippo sees fewer lines after the update.
- A line that the person dropped before the update can come back in other words, because no model call is told about it.
- A rule that the person typed at home, or in two projects, before the update is on no page until a build. A message older than 30 days is gone, so its rule does not come back.
- Rules typed in a folder that is now deleted leave the page.
- A deleted folder below a project that is still there counts as that project. A build reads its messages for that page.
- After `hippo forget --person` between the update and the next build, a rule typed at home, or in two projects, does not come back until the person types it again.
- A build that runs at the same moment as `hippo forget --person` can still write the name.
- When `hippo forget --person` finds nothing to delete, it changes no file. The next build then reads the last 30 days again.
- When the remote address of a project changes, its page stays under the old name, and `hippo projects merge` does not move it.
- The folder of each message picks its page, also when a chat changes its folder.
- The limit of the 30 newest parts holds for each project. A first build can therefore make more calls than before.
- A sentence that the person typed at home can still match a prompt in a project, when hippo saved it as a plain note. This decision does not change that.

## Reconsider when

- A later test finds rules for all projects well enough to show them everywhere.
