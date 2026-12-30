### Fixed

- **An admin can see which outside texts came in before the arrival screen.** After an upgrade, recall still gave Slack and GitHub texts that no screen had read, and nothing listed them. `hippo quarantine unscreened` lists them with the source, the author, the date and a short framed preview, and names the commands that remove one or refuse its text. It changes nothing, reads your own company only, and has `--json` and `--global`. hippo 1.50 to 2.x left no sign on a text that passed the screen, so the list can include such texts, and it says so.

No ledger row: a new list, no behaviour that broke.
