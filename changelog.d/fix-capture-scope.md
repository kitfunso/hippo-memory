### Fixed

- **A saved note keeps the restricted scope of what the session read.** On a shared store, hippo records the restricted scopes that a person is shown, so that what it saves from their session stays with the people who can read them.

### Changed

- **Schema v70 adds one table, `private_reads`.** After the first record on a shared store, a version older than 3.30.0 refuses that store.
