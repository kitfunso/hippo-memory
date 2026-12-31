# A rule typed on a shared store names its repository

Date: 2026-12-31
Status: accepted
Links: `captureDedup` in `src/surface/capture/command.ts`; `canStopRule` in `src/base/memory/rule-replaces.ts`; `remoteName` in `src/base/scope/project-identity.ts`; docs/ARCHITECTURE.md `sharedStore`

## Context

A person types a correction in a chat. The `.hippo` of the folder is a shared store. Hippo saved the rule as a pin with no project. A row with no project counts as the row of another project. No chat start and no prompt showed it, not even to its author.

## Constraints and evidence

- On version 3.45.1, 53 of 54 typed rules were saved. No second person and no author saw one of them.
- A shared store gives a row no project of its own, because the folder of a server is no caller's project. The capture command runs in the folder of the chat. It knows the repository.
- Only the name of an origin remote is different for each repository. Two repositories can have one folder name and one id in `.hippo-project.json`.
- A typed rule was already an open row (`scope` NULL). Each member can read it with `hippo export` or `hippo recall --cross-project`. A name makes it show by itself in its own repository. It opens no row that a scope closed.

## Decision

- A typed rule (tag `from-user`) on a shared store names the origin remote of the folder in which the command runs. It does so only when the caller names the chat, as each hook does.
- A folder with no origin remote writes no name, as before.
- All other rows stay as before.
- On a shared store, only a row of the same repository stops a typed rule. One exception: a replaced row with no project still stops a second read of its old chat.

## Alternatives considered

- Name the project in `fallbackOrigin`. It would name the folder of the server on the rows of connectors.
- Name the folder or the id of the project file. Two repositories can have the same one.
- Name the project on each writer, behind a check of reads of private notes. Five commands print a restricted note and keep no record of the read. An agent can repeat such a note.

## Consequences

- Rows that were saved with no project stay hidden. There is no migration.
- `hippo remember`, `hippo capture --stdin`, the failed-command hook, stdio MCP, `hippo learn --git`, `hippo import` and the session digest still name no project on a shared store.
- A typed correction that ends a rule now replaces the older rule of the same repository, also when another member typed that one. The old rule is superseded, not deleted. `capture.followUpRules: "model"` now works there too.
- `hippo forget` of a typed rule also reaches the chat rows with no name, and leaves the rows of another repository. `hippo forget` of a note with no name removes only rows with no name. It lists the rule of a repository with the same words as a row that stays.
- The end of a chat now asks for the deletes under the origin remote too. So a deleted rule or decision of a chat summary, which already named its project, no longer comes back when that chat ends. When the summary named another project name (the id in `.hippo-project.json`, or the folder name where no remote exists), it can still come back, as before.
- A person who works from a fork has another origin remote, so the rule does not show there.
- A subfolder with its own `.hippo` link has no remote, so a rule typed there has no name.
- A shared store in a folder above several repositories counts as one folder with no remote.
- When the chat file of one repository is saved from another, a rule that was forgotten in the first can come back as a rule of the second.
- The repository is that of the folder in which the hook runs.
- `hippo capture --last-session` with no named chat takes the newest chat of the computer. That chat can be of another project, so its rules get no name.
- An SSH host alias, such as `git@github-work:team/app.git`, is another name, so a rule does not show between the two.
- A repository inside a checkout that has the `.hippo` counts as that checkout, as before.
