### Added

- **`hippo rules build` makes one page of your own rules, and each new Claude Code session starts with it.** People state rules in passing, in many sessions, and the word patterns of capture miss most of them. The command reads the messages you typed to Claude Code, asks your own Claude Code for the lasting rules in them, and keeps them on one page. A session start shows its first 2,200 tokens. `hippo rules` shows the page and how many lines are left out, `hippo rules drop <n>` takes a line off, and `hippo rules forget` deletes it. It uses your Claude plan or key, runs only when you type it, and `--dry-run` prints the size first. A project with `capture.userMessages` off is left out. Keys and passwords are masked before a message goes to Claude, also inside bold, italic or code marks and after a command-line flag such as `--token`.

### Fixed

- **`"capture": false`, or a `capture` setting that hippo cannot read, now stops hippo from saving the messages you type.** Before, it saved them all the same. This includes `"capture": true` and `"userMessages": "true"`: to have them saved, write `{"capture": {"userMessages": true}}` or leave the setting out.
