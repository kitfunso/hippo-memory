### Fixed

- **The help now says that a backup keeps the text of a forgotten note.** Copies in `.hippo/backups/` stay until you delete them.
- **`hippo trace` no longer cuts an emoji in half.** A long note could end in a broken character.
- **`hippo context --format json` always prints JSON.** It printed nothing when no note matched. A wrong `--format` or `--framing` now fails and names the values you can use.
- **The dates that hippo prints are your own day.** They were the UTC day, so a note saved late in the evening could show another date.
- **`hippo help <command>` prints the help of that command.** It printed the general help.
- **The help of recall, remember, context and forget names every flag they read.** More than ten flags were missing, such as `recall --limit` and `forget --dry-run`.
