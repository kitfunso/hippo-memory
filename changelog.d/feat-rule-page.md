### Added

- **`hippo rules build` makes one page of your own rules, and each new Claude Code session starts with it.** People state rules in passing, in many sessions, and the word patterns of capture miss most of them. The command reads the messages you typed to Claude Code, asks your own Claude Code for the lasting rules in them, and keeps them on one page. A session start shows its first 2,200 tokens. `hippo rules` shows the page and how many lines are left out, `hippo rules drop <n>` takes a line off, and `hippo rules forget` deletes it. It uses your Claude plan or key, runs only when you type it, and `--dry-run` prints the size first. A project with `capture.userMessages` off is left out.

### Fixed

- **Hippo now also masks a key inside bold, italic, code or `_` marks, and a password or token after a command-line flag such as `--token` or `--db-password`.** The mask did not read through Markdown marks, and the only flag it knew was `--password`. It also hides each part of a login token (JWT) after a name such as `token:`, where it left two of the three.
- **A memory that holds a password after a command-line flag, or a key under marks, is now flagged as a secret.** So it is no longer shared between projects, and one from the global store no longer shows by itself in a session. `hippo recall` still finds it.
- **`"capture": false`, or a `capture` setting that hippo cannot read, now stops hippo from saving the messages you type.** Before, it saved them all the same. This includes `"capture": true` and `"userMessages": "true"`: to have them saved, write `{"capture": {"userMessages": true}}` or leave the setting out.
