### Fixed

- **What was said before Codex shortens a chat is now saved.** Codex drops the older messages from a long chat, and hippo had no hook for that moment, so a rule or decision from them was saved only at the end of a session, and only with the launcher wrapper. hippo now adds a `PreCompact` and a `PostCompact` hook for Codex, through `hippo hook install codex`, `hippo setup` or `hippo init`, and saves the new messages once. A store that is busy at the first hook is tried again at the second. Trust both hooks in Codex's `/hooks`; until then Codex skips them.
