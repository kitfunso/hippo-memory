### Fixed

- **A Slack message or a GitHub comment that is deleted or edited at its source now takes its shared copy in the global store with it.** `hippo sleep` can share a project memory with every project on the computer. A delete or an edit in Slack or GitHub removed the memory from the project, and the copy went on reaching other projects. The copy of the old text now goes too, also when a parked Slack event is replayed and when a reviewer approves a held GitHub edit. The next sleep can share the new text. A copy that a person promoted stays, and an edit leaves a fact that a person pinned in the project. A copy that an earlier delete or edit left is still there: run `hippo forget <id> --archive --reason "<why>"` in the folder of the global store to remove it.
- **A busy global store now gives one plain warning line.** A command that could not remove a shared copy printed a stack trace beside its message, which read as a crash. The line now names the copy and the reason.

### Changed

- **`connectorEvents.markEventSeen` and `quarantine.decideQuarantined` can answer a `removed` field.** It holds the rows that the call removed. The field is optional, so a store of your own that leaves it out works as before, and its shared copies stay.
