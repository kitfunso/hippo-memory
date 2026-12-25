### Fixed

- **OpenClaw and Pi on Windows start the hippo that npm installed.** Each call failed, because Node cannot start a `.cmd` file by itself.
- **OpenClaw keeps the project memories after the first message.** They were in the first prompt only. The plugin reads them again after five minutes, so a note that you forget leaves the prompt. A hippo error no longer lands in the prompt.
- **Pi sees the project memories.** The extension gave them at a point where Pi does not read them, so no prompt ever had them.
- **Pi loads hippo in a folder that has no store yet.** It said that hippo was not installed.
- **OpenCode no longer runs a full sleep after every reply.** It now waits for enough new notes, 50 by default. The daily run does the rest.
