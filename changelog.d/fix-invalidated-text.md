### Fixed

- **`hippo sleep` treats an invalidated memory as out of date.** It merged the old text with current memories, where it read as current, and shared it to the global store. Now it does neither. It also cuts the text out of a merged memory made before, and the texts that stay lose the `[stale]` mark. Closed decisions and policies follow the same rule.
- **`hippo invalidate` removes the shared copy of each memory it weakens, and says so.** Other projects still read the old text as current. `--dry-run` and the help say it too. A copy that you promoted stays, and the reply names it. A merged copy that was shared before this version stays. To remove it, run `hippo forget <copy-id>` in the global store's folder (`~/.hippo`); `hippo recall` shows the id.
