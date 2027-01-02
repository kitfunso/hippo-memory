# One rule page for each project

Date: 2026-12-31
Status: accepted
Links: `src/domain/rule-page/book.ts`; `src/infra/rule-page-file.ts`; `src/infra/files/person-files.ts`; `src/surface/cli/rules.ts`; `src/surface/cli/session-rules.ts`; `src/base/scope/read-admission.ts`; `docs/decisions/2026-12-25-rule-page.md`

## Context

hippo kept one rule page for all projects. A chat in the home folder, or in a folder with no project, got the rules of each project. A line with no project name showed in every project. One join call read the messages of all projects.

## Constraints and evidence

- A rule can hold facts of one client or one repo. It must not reach another one.
- A list of words cannot tell which rules are for all projects. On 24 users that it had not seen, it found 59 of 100 such rules, and one rule of one project showed in another.
- The builder and its prompts passed their test. They stay as they are.
- 72 of the 168 rules of the test users were for all projects.

## Decision

- A line shows only in the project where the person typed its rule, and in the worktrees of that project. A worktree with a hippo store of its own, in a repo with no remote and no `.hippo-project.json`, is a project of its own. Home and folders with no project share one page, and it shows only there.
- `rule-pages.json` in the global store holds one page for each project id, the next line number, the read time of typed builds and the time when the last build ended.
- A project shows the page under its id, and beside it each page under another id that its folder has: the id of its remote, and the folder's own. So a new name hides no rule, and a checkout with a project file of its own also shows the rules typed in another checkout of its remote.
- An id of a folder belongs to that folder and its worktrees only. A build that reads a message from that folder moves the page under such an id into the page of the project and joins the two, so a rule that the person takes back goes. The id of a remote can belong to another checkout too, so its page stays where it is, and no build of another id reads it.
- A typed build runs the builder one time for each project, with the messages of that project only. A stop keeps the finished pages. The read time of a page moves as its project is read.
- Line numbers are unique over all pages, so `hippo rules drop <n>` needs no project name. A line keeps its number only while its words stay the same.
- The one page of an older hippo is in `rule-page.json`. hippo does not read it for any page or prompt, and does not move it. Only `hippo rules forget` and `hippo forget --person` touch it, so a person who goes back finds it as it was.
- The new pages start empty. While the old file is there and no typed build has finished, session start and `hippo rules` ask in one sentence for one build. A build has finished when the new file holds the time of its end. Session start says nothing when `capture.userMessages` or `pinnedInject.enabled` is off, for a shared store and for another tenant.
- The first build that finishes says where the old page stays. `hippo rules forget` deletes both files. When the new file holds a switch for automatic builds, it stays with the switch and no page.
- A person can switch automatic builds with `hippo rules on` and `hippo rules off`, and the switch is in `rule-pages.json`. `2027-01-02-the-rule-page-builds-itself.md` says what hippo then does, when a chat start still asks for a typed build, and what `hippo forget --person` does to the read time.
- A deleted folder has no page, because no chat could show it. A build leaves out a gone folder that lies in no project, and counts it. `hippo rules build --deleted-folders` stays accepted, says so and reads nothing. This replaces the points of the 25 December record about deleted folders.
- `hippo forget --person` cuts the name from both files. The older hippo read the messages up to the read time of the old page. So the new pages get that read time when they have none or an earlier one, and a later build reads none of those messages.
- In a chat with no project, the prompt hook leaves out a saved typed rule that carries a project.
- Below the page and the typed rules a chat start prints one line: check the change and the commands against each rule before the end. In real chats with Sonnet and a plain rules file, such a line went with 18 broken tasks of 70, against 33 without it. With Opus the two were 7 of 103 and 5 of 107, so there it showed no gain. It costs about 30 tokens a chat. A chat with no page gets no such line.

## Alternatives considered

- One page for all, with a list of words that finds "for all projects". It failed the test above.
- Take the old page apart by the project of its notes. The old file does not say for each note where it was typed. Released versions wrote three forms of a project name, `null` stands both for home and for two projects, and a deleted folder has a label. Each guess could hide a rule or show it in the wrong project.
- Show only one page of a project, and copy the earlier page to the new id. When a second checkout built first, its page hid the rules of the first folder.
- `hippo rules build --deleted-folders` makes pages for deleted folders. With one page for each project such a page shows in no chat.

## Consequences

- A rule for all projects shows only where the person typed it, until they type it in the other project.
- After the update a page is empty until `hippo rules build` runs once, or until the first run does that build.
- That build reads the session files that Claude Code still keeps, which are the last 30 days by default. A rule from an older chat is not on the new page. The person can read it in the old file.
- A line that the person took off the old page can come back.
- To go back, the person installs the older hippo. Its `hippo rules forget` leaves `rule-pages.json`.
- Rules typed in a folder that is now deleted do not come back.
- A deleted folder below a project that is still there counts as that project. A build reads its messages for that page.
- After `hippo forget --person` before the first build, a rule that was typed before the read time of the old page does not come back until the person types it again.
- The file holds the time when the last build ended. A build that stopped part way does not change it, so the sentence stays and the 14 days go on. A build that finds no message has ended too.
- A build leaves out a project whose settings hippo cannot read, and no later build reads the messages that it left out. The one page of 3.46.0 did the same.
- A build that runs at the same moment as `hippo forget --person` can still write the name.
- When `hippo forget --person` finds nothing to delete, it changes no file. The next build then reads the last 30 days.
- When a project loses its project file, or its remote address changes or goes away, its page stays under that name, and `hippo projects merge` does not move it.
- hippo knows the earlier id of a folder from the marker that a chat start writes when the home store exists, or that hippo writes when it opens the folder's own store. With no marker the earlier page shows only in `hippo rules --all`.
- A project file comes with Git. A worktree or a branch without it goes by the earlier id, so it does not show the rules typed under the new one. With no remote its page can be gone, because a build moved it.
- Rules typed in a folder before `git init` stay on the page of home when a build has read them.
- With `projectIdentity.remote: false` a repo goes by its folder name, so two repos with the same folder name share one page.
- A page under a remote's id beside a project file keeps a rule that the person took back, until `hippo rules drop <n>`.
- The folder of each message picks its page, also when a chat changes its folder.
- The limit of the 30 newest parts holds for each project. A first build can therefore make more calls than before.
- A sentence that the person typed at home can still match a prompt in a project, when hippo saved it as a plain note. This decision does not change that.

## Reconsider when

- A later test finds rules for all projects well enough to show them everywhere.
