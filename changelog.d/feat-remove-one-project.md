### Added

- **Remove one project's notes.** `hippo projects remove <name>` shows what would go and what stays. Add `--apply` to remove live, replaced, faded and raw notes, what hippo made from them and copies it shared to the global store. Use `--global` to work on the global store itself.
- **Put the notes back.** Each removal saves one private file and prints the `hippo import --file "<path>"` command. The file holds the text until you delete it. Import checks the original stores' logs and keeps the notes' IDs, links and pins. It skips notes already there and notes forgotten, archived or rejected since, the shared copies of the notes it skips or of a rejected text, and a note whose text names a person whom `hippo forget --person` took out of the same project or the global store since. That command names the file, as an import can bring back a note about a person it found only elsewhere. A joined note, a fact or a summary that still holds a rejected text comes back, and the answer names it with the command that takes it out.

No ledger row: this is a new command.
