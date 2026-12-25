### Fixed

- **`hippo serve` protects its key file on a work PC that is joined to Entra ID.** Windows refused the first call, so the key kept the rights of its folder. The warning now names the right file.
- **`hippo_remember` says when a note is saved for every project.** In a folder with no store the note goes to the global store, and the reply did not say so.
