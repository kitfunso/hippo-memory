### Fixed

- **Two folders with one name are two projects.** A folder with no `origin` remote and no `.hippo-project.json` has an id of its own in the global store, kept in `hippo-folder.json`, so a rename or a move keeps its notes and `hippo sleep` no longer shares them by itself.

### Changed

- **`hippo setup` names the projects a new agent can read.** Each project in the global store gets one line with its count and a sample note, and the text says how `HIPPO_HOME` gives an agent a store of its own.
