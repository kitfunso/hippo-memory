### Fixed

- **`hippo recall` finds names like `scrape_mode` and words with accents again.** The word index split them, but the ranking did not, so the right note was dropped.
- **HTTP recall gives no notes for a word that no note holds.** It answered with the oldest notes as top hits and counted them as used.
