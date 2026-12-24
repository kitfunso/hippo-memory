### Fixed

- **A GitHub import no longer stops at a one-word comment or leaves items out.** A comment such as "ok" is too short to store, and it stopped each later import at the same place. It is now skipped. `--since` with an earlier date now reads the older items too, and a date that does not exist or is still to come is refused. An item that someone edits while the import runs is read again by the next one.
