### Fixed

- **A retired memory now tells what replaced it, when, by whom and why.** `hippo inspect <id>` prints the day, the actor, the replacement and the reason, and `hippo explain` shows them for a retired memory in its list. This covers supersede, invalidate, a replaced or closed decision or other record, a Slack or GitHub edit or delete, and a duplicate that sleep removed. A fact that was not stored reads `not recorded`.
- **`hippo invalidate --reason` keeps your words.** They are now in the audit log, where `hippo audit list` shows them to an admin. A forget, a reject or a source delete of the memory removes them. The reason for a private memory is not kept.
- **A text that was edited or deleted at its source stays hidden.** `inspect` says so. It tells this only to an admin who reads the folder's own store. On a shared team store run from a project folder, and for the global store read from a project folder, it still answers `Memory not found`.
- The reason of a sleep removal now reads `dedup: same text as <id>`, and the reason of a GitHub edit ends with the address of the item.
