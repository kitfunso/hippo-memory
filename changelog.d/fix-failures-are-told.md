### Fixed

- **A busy store no longer hides a saved note or a recall.** The counter failed after the work was done, and the caller got an error.
- **A project merge with a locked file is reported as done.** It had landed, but the command ended in an error.
- **You are told about a failed sleep, also when another session ended after it.** The next session end wiped the message. The line now names the store.
- **On Windows a second dashboard no longer replaces the link of the first.** All stores wrote the same `dashboard.url`. A port other than 3333 now has its own file, `dashboard-<port>.url`.
