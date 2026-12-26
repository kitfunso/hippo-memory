### Fixed

- **A git worktree outside its repo now finds the repo's memory store.** Tools such as Orca and Conductor give each agent such a worktree, where `hippo recall`, `hippo context` and the prompt hook saw no store. They now use the main checkout's `.hippo`, and a note saved from the worktree carries the repo's project name. A worktree with its own `.hippo` keeps it. `hippo init` in such a worktree now stops and names the store, as it does below a parent folder; `--use-parent` carries on with it.
