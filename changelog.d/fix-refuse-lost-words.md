### Fixed

- **`hippo forget`, `reject`, `invalidate`, `supersede`, `resolve`, `dedup` and `sleep` stop when they do not know `--global` or `--tenant`.** `hippo invalidate --global` gave a warning and then changed the project store. Now nothing changes.
- **A text flag with nothing after it is refused.** `--context`, `--note` or `--from` at the end of a command saved the record without that text. Now nothing is saved, and the message names the flag.
- **`hippo predict` refuses `--actual` and `--estimate` with no value.** An empty value was saved as 1 and moved your hit rate.
- **`hippo outcome`, `forget` and `invalidate` refuse words that they would ignore.** `hippo outcome --good <id>` marked every note of the last recall, and `hippo forget a b` removed only one. Give one ID or one quoted text at a time. `process new`, `policy new`, `skill new` and `brief new` do the same: put a name of two words in quotes.
- **Hippo tells you when it saved a short flag as text.** Hippo has long flags only, so `-t error` became part of the note without a word.
- **`hippo remember --layer` now says that it does not read this flag.** The command took `--layer semantic` without a word and saved the note as episodic.
