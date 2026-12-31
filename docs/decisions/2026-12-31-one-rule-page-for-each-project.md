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
- In a test of 72 saved pages, 435 of 437 lines stayed when the page came apart by project, and 2 waited for a build.
- 72 of the 168 rules of the test users were for all projects.

## Decision

- A line shows only in the project where the person typed its rule, and in the worktrees of that project. Home and folders with no project share one page, and it shows only there.
- `rule-page.json` is version 2: one page for each project id, the next line number and the read time of typed builds. An older hippo cannot read it and does not write over it.
- A typed build runs the builder one time for each project, with the messages of that project only. A stop keeps the finished pages. The read time moves when each project is read.
- Line numbers are unique over all pages, so `hippo rules drop <n>` needs no project name.
- The page of an older hippo comes apart by the project of its notes. A line with notes of two projects goes. Its notes stay, and the next build makes its rules again.
- In a chat with no project, the prompt hook leaves out a saved typed rule that carries a project.

## Alternatives considered

- One page for all, with a list of words that finds "for all projects". It failed the test above.

## Consequences

- A rule for all projects shows only where the person typed it, until they type it in the other project.
- A person with a page of an older hippo sees fewer lines after the update.
- That page lists its dropped lines with no project. hippo keeps the list when all notes are of one project. With more projects it forgets the list, so that no call holds the words of two. A line that the person dropped before the update can then come back.
- A rule that the person typed in two projects before the update is on the page of home only.
- A rule of a deleted folder that was in no project shows in no session. `hippo rules --all` prints it.
- The limit of the 30 newest parts holds for each project. A first build can therefore make more calls than before.
- A sentence that the person typed at home can still match a prompt in a project, when hippo saved it as a plain note. This decision does not change that.

## Reconsider when

- A later test finds rules for all projects well enough to show them everywhere.
