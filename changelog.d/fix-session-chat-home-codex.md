### Fixed

- **With several Codex windows open, closing one no longer saves another folder's chat.** Codex keeps one history for all its windows, so hippo could read the session of a different project. It now reads only a session that started in the folder of the window that closed: the one you typed in last. It saves nothing when no session belongs to that folder, as when `--cd` started Codex elsewhere.
