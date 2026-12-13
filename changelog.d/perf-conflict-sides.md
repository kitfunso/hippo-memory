### Changed

- **Sleep's conflict check is faster on a large store.** The check looks for pairs of memories that say opposite things, and it took most of a sleep's time. It now skips memories whose opening words cannot form either side of a conflict, and it tests for opposite words before it measures word overlap. It finds the same conflicts as before.
