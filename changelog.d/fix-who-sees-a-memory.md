### Fixed

- **Two folders with one name are two projects.** A folder with no `origin` remote and no `.hippo-project.json` has an id of its own in the global store, kept in `hippo-folder.json`, so a rename or a move keeps its notes and `hippo sleep` no longer shares them by itself. Notes that an older version saved in the global store under a plain folder name now reach only the folder their session ran in, which takes them back by itself. `hippo doctor` counts the rest and names the command that gives them to a folder. The rule page keeps such a folder's lines out of the session until you run `hippo rules forget` and `hippo rules build`.
- **A failed command in a git folder with no store is a lesson of that folder.** It went to every project before. A lesson that an older version saved this way names no folder, so it still does: `hippo forget <id>` takes it out.
- **Git lessons in the global store stay with their project.** `hippo sleep --global` in a project, and `hippo_learn` in a folder with no store, saved commit subjects for every project. A git lesson saved so by an older version still reaches them all.
- **`hippo_conflicts` keeps to the project of the folder it runs in.** On the global store it printed the open pairs of every project, with their text. At home it still does.
- **An MCP server that starts outside a project reads and saves for the project of the folder your editor has open.** With no store in that folder, it read the notes of every project. When the window holds several projects, hippo refuses the call and names them: open one project per window.

### Changed

- **`hippo recall` keeps to this project by default.** It shows this project's notes and the notes of no project, as `hippo context` does; the MCP recall tool, `GET /v1/memories` and `hippo explain` follow the same rule. When matches of other projects stay out, one line gives the count, at least, and names `--cross-project`, which adds them (`cross_project` over MCP and HTTP). A folder of no project, such as your home folder, still reads every note, and `{"contextProjectIsolation":false}` opens recall as it opens context.
- **`hippo setup` names the projects a new agent can read.** Each project in the global store gets one line with its count and a sample note, and the text says how `HIPPO_HOME` gives an agent a store of its own.
- **The README says who sees a memory.** One table covers the same project, another project, two folders with one name, a reader of your commits and `HIPPO_READ_ONLY=1`.
- `resolveProjectIdentity().name` is the folder's id, such as `api~1f0c9a2b`, for a git folder with no store, no remote and no project file.
