### Added

- **hippo keeps your rule page by itself.** After a Claude Code chat it reads what you typed and changes the page of that project. It uses one small Sonnet call at the end of a chat, and after a reply when messages have waited 10 minutes. You type nothing.
  - It is on for a Claude Pro, Max or Team login. Your first chat after `hippo init` tells you one time, and hippo reads what you type after that. In VS Code and in the desktop app Claude tells you. `hippo rules off` ends it, and `hippo rules on` starts it again.
  - With an Enterprise login, or one that names no plan, Claude asks you one time.
  - With an API key, a Console login, Amazon Bedrock, Google Vertex or no login it never runs. `hippo rules build` works as before.
  - `hippo rules` ends with a line that says if it is on, and why the last run stopped.
- **After the update the first run builds your page from the last 30 days.** This one build uses more of your plan than a normal run, and the line at the chat start says so.
- **A line never holds a name, a number, a path or an address that you did not type.** When Claude writes one, hippo puts your own words in the line.

- **Private stays private.** hippo reads no chat that you asked to keep private, and no chat that you typed while saving was off, also not after you switch it on again.

### Changed

- **`hippo init` adds the Claude Code hooks in each project when Claude Code is on your computer.** Before, the project needed a `CLAUDE.md` or a `.claude/settings.json`.
- **After `hippo forget --person` your rule page reads no message from before the delete.** If a rule is missing then, type it again.

### Known limitations

- hippo makes at most 300 such calls a day. When your plan is at its limit and has paid extra usage, a call can use that.
- When Claude gives no answer for a message each time, all pages wait for it, for 30 days at most. `hippo rules` shows the cause, and `hippo rules build` still works.
- A run joins no lines. When two lines say nearly the same, `hippo rules build` joins them.
- A rule in a slash command or in a pasted block is not read.
- A chat whose terminal you close in the middle of a reply is read when you go on with it, or by `hippo rules build`.
- After `hippo rules forget`, a `hippo rules build` reads the last 30 days again, also messages from before a `hippo forget --person`.
- `hippo forget --person` changes nothing when hippo does not find the person, so a later build can read the name.

No ledger row: nothing here mends a released fault.
