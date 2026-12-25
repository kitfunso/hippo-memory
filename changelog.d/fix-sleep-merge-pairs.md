### Fixed

- **Sleep on a large store no longer spends most of its time looking for look-alike notes.** The search compared the word sets of every pair that shared a common word, so five times the notes took 25 times as long. At 50,000 notes that search took 58 of 143 seconds. It now counts shared words through an index and finds the same pairs.
