### Fixed

- **A shared store no longer takes one person's things without being asked.** With `"sharedStore": true`, a session end saved what you typed, the note hooks copied your agent's memory notes, and the daily job and `hippo init --scan` learned your commits (`--scan` your notes too). None of these happen now. `hippo learn --git` and `hippo import --agents` typed by you work as before. Rows saved before stay: find them with `hippo recall` and remove one with `hippo forget <id> --archive --reason <why>`.
