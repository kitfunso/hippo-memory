### Fixed

- **An ordinary commit no longer marks unrelated memories stale.** A commit such as "move user settings to their own page" or "raise the limit from 10 to 25" halved the half-life of notes that shared one word. Now only a named tool change counts. "hippo invalidate" also needs every word of its pattern to match.
