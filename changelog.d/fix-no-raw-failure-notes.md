### Changed

- **Hippo no longer saves the raw error text of a failed command as a note; the error log still counts each failure.** This is for the hooks of Claude Code and the Copilot CLI, and for a shared store. In one real store, 9,053 of 77,948 notes were such texts. The log holds hashes of an error and never its text. Notes that you or your agent save with `hippo remember --error` work as before, and the error notes you already have stay as they are. `hippo watch` and the OpenClaw and Pi plugins still save errors.
- **`hippo failures` tells from the log alone that an error came back.** Its `errors` line now says how many of the errors the log had seen before. The log keeps 90 days. `hippo failures --json` has the count as `seenBefore`.
- **For a server that calls `captureFailureForCaller`:** it answers `stored` for each error it logs, a repeat too, and throws when the log cannot be written.
- **The hippo block in `CLAUDE.md` no longer says that hooks store failed tool calls.** Run `hippo init` again in a project to refresh the block there.
