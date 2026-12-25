### Fixed

- **The GitHub import names the scope that holds its items.** A plain recall does not search a private scope, so the import looked empty.
- **`hippo github backfill` waits when GitHub asks it to slow down with a 403.** Only a 429 or a used-up quota was read as a pause, so any other 403 stopped the whole import.
- **An imported Slack or GitHub message keeps its own date.** Every row was dated by the import, so an old message came before a newer note. A missing or future date still becomes the time of the import.
- **A replay of a deleted GitHub issue removes the issue.** It stored the text of the deleted issue again.
- **A command from Slack is stored as it was typed.** Slack sends `&`, `<` and `>` in another form, and hippo stored that form, so a copied command did not run.
- **`github dlq list` and `slack dlq list` show the newest parked deliveries.** They printed the oldest 100 rows, so a failure of today was not in the list. A line now says when older rows exist.
- **`slack backfill --tenant` is refused in place of being ignored.** The channel was stored in another tenant without a word. The refusal names `HIPPO_TENANT`.
