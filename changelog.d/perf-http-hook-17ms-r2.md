### Changed

- **The HTTP prompt hook answers about 4 ms sooner.** A prompt hook request resolves each store path once, the store walk stops at the first `.hippo` folder, the skip row and the inject rows go to the ledger in one write, and the delivery recorder starts after the recall is posted. On a 38k-memory store a turn took 16.6 ms instead of 20.8 ms (median of 96 paired turns under 50% CPU load), with the same reply text and ledger rows.
