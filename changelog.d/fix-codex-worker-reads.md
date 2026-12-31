### Fixed

- **The save after a Codex session reads only its own chat.** From the chats of other folders it reads the start, up to the end of the first line, however large they are. Which chat is saved and what is saved stay as they were.
- **That chat is read one time.** Its messages, its hand-over note and the time it began come from the same read. Only a chat over 64 MB has its start read once more.
- **The save opens the memory store a few times, not once for each step.** What it reads of the store stays small, also after a long chat.
- **When a Codex chat is locked or was just deleted, hippo takes the next chat of your folder.** The session log names a locked file.
