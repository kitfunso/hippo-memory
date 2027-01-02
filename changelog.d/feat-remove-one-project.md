### Added

- **Remove one project's notes.** `hippo projects remove <name>` shows what would go and what stays. Add `--apply` to remove live, replaced, faded and raw notes, what hippo made from them and copies it shared to the global store. Use `--global` to work on the global store itself.
- **Take a removal back.** `hippo projects remove <name> --undo --apply` brings the notes back for 7 days, as `hippo forget --undo` does for a person. Run it in the folder where you removed them. After 7 days there is no way back. If a text of the removal was rejected since, nothing comes back until `hippo unreject`. `hippo forget --person` deletes the undo files of all removed projects and lists them first. Two removals of one name in 7 days come back together. If the step in the global store fails, the copies stay, and the command names both ways on.

No ledger row: this is a new command.
