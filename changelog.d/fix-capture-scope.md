### Fixed

- **A saved note keeps the restricted scope of what the session read or wrote.** On a shared store, hippo records the restricted scopes that a person is shown or saves a note in, so that what it saves from their session stays with the people who can read them.

### Changed

- **`hippo_remember` asks who can see a note after a restricted read or save.** On a shared store, a call within 24 hours of one must name a `scope`: one that the key can read, or `open`. Until then it saves nothing and lists the choices.
- **`hippo failures` has a `not saved` row.** It counts the lessons left out because the session read restricted notes.
- **Schema v70 adds one table, `private_reads`.** After the first record on a shared store, a version older than 3.30.0 refuses that store.
