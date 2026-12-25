### Fixed

- **`hippo import` reads files that Windows PowerShell saved.** A UTF-16 file ended in an error or in notes that no search found.
- **A JSON file no longer comes in as raw lines.** Hippo reads the notes it lists, or says why it cannot.
- **`hippo capture --file` reads files that Windows PowerShell wrote.** It found nothing in them.
- **`hippo import` on a folder says what to do.** It ended with a system error.
- **`hippo export notes.md` writes markdown, and an unknown format is refused.** Both wrote JSON and reported success.
