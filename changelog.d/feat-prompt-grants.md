### Changed

- **A mapped project shows its team notes.** On a server with a project write gate, the prompt block, `GET /v1/context` and the person's own handoff in `hippo_recall` show the rows of the project's team scope when the gate names it and the caller can read it. No other grant is shown. Each prompt records that scope as read in its window, so a note of that session is saved there. A rule you stated has no scope, so `hippo session-rules` is unchanged.
- **A window in long use stays known.** A new session in a window renews its record.
- **Store adapters** can take `grants` on the context read filters and `ownScope` and `grants` on `HandoffFilter`. A store that ignores them shows no team row.
