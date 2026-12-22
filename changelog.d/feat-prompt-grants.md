### Changed

- **A mapped project shows its team notes.** On a server with a project write gate, the add-on prompt block and `GET /v1/context` show the rows of the project's team scope when the gate names it and the caller can read it, and no other grant. The person's own handoff in `hippo_recall` shows when a recall of that person can show its scope. The server's own hook route, `POST /v1/context/prompt`, shows open rows only. Each add-on prompt records the team scope as read in its window, so a note of that session is saved there. A rule you stated has no scope, so `hippo session-rules` is unchanged.
- **A window in long use stays known.** A new session in a window renews its record.
- **Store adapters** can take `grants` on the context read filters and `ownScope` and `grants` on `HandoffFilter`. A store that ignores them shows no team row.
