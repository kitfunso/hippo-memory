# One command forgets a person, and one brings the person back for 7 days

Date: 2026-12-30
Status: accepted
Links: `src/surface/cli/forget-person.ts`; `src/api/memories/forget-person.ts`; `src/store/sqlite/maintenance/person.ts`; `src/store/sqlite/maintenance/person-remove.ts`; `src/store/sqlite/maintenance/undo.ts`; `src/host/undo-file.ts`; `docs/ARCHITECTURE.md` "Forget a person"

## Context

A person asks a user to delete what hippo holds about them. `hippo forget <id>` takes one note. The user must find each note, in each project and in the home store. The records (a decision, a task, a customer note), the search index, old copies of the store and the logs keep the name.

## Constraints and evidence

- On a made-up store with one name in 9 notes and 6 tables, the old way took 9 commands and left the name in all 6 tables.
- A record without its note loses its link to a project and to a scope. So a record cannot simply go.
- A note in a personal scope belongs to its owner. The person who runs the command may not read it.
- An agent can run each command that a user can run. A wrong name typed by an agent would delete the wrong notes.
- A server or another window can write to the store at the same time. The search takes seconds on a large store and the write lock must be short.

## Decision

- A note that names the person goes whole, with the facts, summaries, joined notes and shared copies made from it. Its text cannot be saved again.
- A record stays and loses only the name: `[removed]` stands in its place. A note that a decision or another record stands on stays too, without the name.
- Team notes of a given user id stay, without the id. The keys of that id stop.
- Personal notes of other people are counted. The command does not list them and does not change them.
- Only a person at a terminal can delete. The person types the name. An agent gets the list and the command to give to a person.
- `hippo forget --undo` brings the last delete back for 7 days. The undo file is on disk before the delete is final.
- The command searches again after the delete, and it names each place that it does not clean.

## Alternatives considered

- Hide the person with a mark. The name stays in the file, and each reader needs the same rule.
- Cut the name out of each note. A sentence about a person tells who it is without the name.
- Delete the records too. A project loses its decisions.
- No undo. A name with two bearers, or a wrong `--also`, would cost notes for good.
- Change the folder and project names. A changed folder name breaks the link between a note and its project.

## Consequences

- The undo files hold the name for 7 days, in the home folder, for the user alone to read.
- A delete makes the store file anew, so it needs free disk space of the size of the store.
- Limit: this works on a file store (SQLite). A server with another store refuses the command.
- Limit: exports, support bundles, Git history, backups that a user made and the notes of an agent itself are named by the command. They are not cleaned.
- Limit: hippo does not guess a nickname, a wrong spelling, a Slack id or a GitHub name. The user adds each one with `--also`.
- Limit: new words about the person that somebody saves later are a new note.
- Limit: a graph name or a record whose note is gone has no way to a scope. So it is listed and changed, also when its note was a personal one.
- Limit: folder names stay, also as the `path:` tag of a note.
- Limit: each undo file goes 7 days after it was written. A delete that goes on some days later says the date of its first file.
- Limit: a sleep between the delete and the undo can join notes. One text can then stand in two notes.
- Limit: the stop for agents prevents an accident. An agent with a real terminal that hippo does not know can type the name.

## Reconsider when

- The team store on Postgres gets the port group `person`.
- A user needs an undo of more than 7 days.
