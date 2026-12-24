### Fixed

- **With several Codex windows open, closing one no longer saves another folder's chat.** Codex keeps one history for all its windows, so hippo could read the session of a different project. It now reads only a session that started in the folder of the window that closed, and saves nothing when it cannot tell which one that is: two sessions from that folder got messages, or `--cd` started Codex elsewhere.
