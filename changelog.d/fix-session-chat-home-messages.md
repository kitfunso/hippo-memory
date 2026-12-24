### Fixed

- **A session run in your home folder no longer saves what you typed.** There the folder's store is the global one, which every project reads, so typed messages could come back anywhere. Claude Code and Codex now save only decisions and lessons from such a session, as the README says. The session-end handoff there still quotes your last messages. Rows saved before stay: `hippo recall` shows them with the tag `user-message`, and `hippo forget <id> --archive --reason <why>` removes one.
