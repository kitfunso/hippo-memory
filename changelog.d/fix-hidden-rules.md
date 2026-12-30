### Fixed

- **`hippo explain` lists the memories that `hippo recall` prints.** It had its own price for each row, so with a small budget, a plan line, a session
  goal or `--physics --include-superseded` it showed rows that recall left out, or another order. Both commands now use one path. The breakdown also names
  the boost of a session goal. When the global store is the store you ask, `mode` and `candidates` count it once.
- **A shortened text ends after a whole letter.** An emoji takes two places in a string, and 29 previews, error texts and stored parts could keep one half of it, which shows as a
  question mark. It touched `explain`, `share`, `watch`, `dag`, `assemble`, `import`, `dedup`, `eval`, `capture`, `sleep`, `github dlq replay`, the refine
  prompt, the graph page and its names, the name that signs a comment, the stored text of a failed command, the
  support bundle, and the error texts of Claude, GitHub, the embedding service, the judge and the hippo server.
- **A log entry is one line for every reader.** The Unicode line and paragraph ends (U+2028 and U+2029) passed into the log, so a text from outside could start a line
  that looked like hippo's own. The plain form now has a space there, and the JSON form has the escape.
- **A text with an accent is one memory, however the accent is spelled, and a search finds it in both spellings.** A Mac file name and some keyboards write an
  accented letter as two parts. It looks the same, but hippo took it for another text: `capture`, `dedup`, `sleep` and a save with the `salience` check on kept both, recall
  showed both, `sync` copied it again, `invalidate` passed it by, and the rule page refused a quote. `recall` did not find a Vietnamese, Greek, Russian, Japanese or Korean word that was saved in the other spelling, and the prompt
  hook did not find a word such as `müller`, `λόγος` or `người` in any spelling. The stored text keeps the spelling you typed, and `dedup` also pairs a copy that an older hippo saved. In the
  package, `duplicateHash` of `store-kit` gives a new value for a text with a two-part accent, and `tokenize` gives the same words for both spellings.
- **A project whose name has an accent is one project on a Mac and on Linux**, when the name comes from a git remote or a `.hippo-project.json` file. The two write such a name with other signs that look the same, so `recall` and `context` hid the shared notes of the other
  computer as "in other projects", `doctor` could warn about the project's own name, and `invalidate --churn` passed those notes by. A server's `projectWriteGate` now gets
  the other spelling in `aliases`, also for a write to a saved memory, so a gate must check `aliases` as well as `project`. `hippo rules` keeps a rule that both spellings
  state in that one project. No stored name changes.
- **`hippo rules` reads your messages in the order of the clock, whatever form their times have.** Times were compared as text, so a message at `10:00:00Z` came after one at
  `10:00:00.400Z`, one moment could be split over two parts, and a message with a zone offset could be read twice or left out. Each time now goes into one form when it is read.
- **Two imports at once store each note once.** An import read the stored notes one time and then wrote, so two `hippo import` runs on one folder or file stored each note twice, and
  neither `dedup` nor sleep took a twin of a vault note away. Now the second run waits for the first and says so. After 10 minutes, or when the lock file cannot be made, it goes on
  with a warning. Of the package's importers, `importVault` takes its turn in the same way. The new file `import.lock.db` in the store folder is kept out of git.

### Known limits

- A few signs look the same as another one, and Unicode swaps them: the Ohm sign for Omega, some Hindi and Hebrew letters, some Chinese and Japanese name signs. Two texts that differ in one of
  these stay two memories, as before, because a search does not always find the one for the other.
- A text that mixes both spellings, such as Vietnamese from a Windows keyboard, gets a second row when the same text comes in one spelling. `recall` shows it once, and `dedup` or the
  next sleep leaves one. `sync` can also copy such a note again, and `dedup` leaves that copy.
- The prompt hook does not find a word that has a mark with no one-part letter for it, such as Yoruba `ọ́` or the capital `İ` of Turkish. `recall` finds it.
- `hippo rules build` keeps one mark for how far it has read, so an older session file that you copy in after a build is not read. To mend this it must keep a record of each message.
- On a shared store, when the server's clock is set back by more than 10 minutes during a session, a private note read after that does not count for the session. A note that hippo saves
  from it can then go to the whole team. To mend this, `private_reads` needs a column with the session of each read, which is a database step.

No ledger row: each fix of this branch has its own new test, and the ledger is being worked on in another branch.
