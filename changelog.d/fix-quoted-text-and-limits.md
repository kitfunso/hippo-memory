### Fixed

- **Quoted text that starts with two dashes is kept.** `hippo remember "--no-verify is banned here"` read the sentence as a flag and refused it. For a text that is one such word, put `--` before it.
- **`hippo dedup` and `hippo sleep` refuse words they do not read.** `hippo dedup dry-run`, with the dashes forgotten, removed memories for real.
- **`hippo invalidate` finds a word at the end of a sentence.** The full stop hid it. Words in Cyrillic, Greek or Arabic letters are now found too.
- **`--limit 0` and `--days 0` are refused by name.** Recall, explain and context read 0, -1 and 2.5 as no limit. Dormant, tokens and failures used their default.
- **`hippo forget` names a record that still holds the text.** It printed Forgot, while `note list` or `skill export` still showed the full text. `hippo reject` says it too.
