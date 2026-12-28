### Fixed

- **Two folders with one name are two projects.** A folder with no `origin` remote and no `.hippo-project.json` has an id of its own in the global store, kept in `hippo-folder.json`, so a rename or a move keeps its notes and `hippo sleep` no longer shares them by itself.

### Changed

- **`hippo recall` keeps to this project by default.** It shows this project's notes and the notes of no project, as `hippo context` does; the MCP recall tool, `GET /v1/memories` and `hippo explain` follow the same rule. When matches of other projects stay out, one line gives the count and names `--cross-project`, which adds them (`cross_project` over MCP and HTTP). A folder of no project, such as your home folder, still reads every note, and `{"contextProjectIsolation":false}` opens recall as it opens context.
- **`hippo setup` names the projects a new agent can read.** Each project in the global store gets one line with its count and a sample note, and the text says how `HIPPO_HOME` gives an agent a store of its own.
- **The README says who sees a memory.** One table covers the same project, another project, two folders with one name, a reader of your commits, a team server and `HIPPO_READ_ONLY=1`.
