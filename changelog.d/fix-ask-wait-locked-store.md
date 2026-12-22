### Fixed

- **`hippo ask wait` keeps waiting when another process holds the store's write lock.** One locked look used to end the wait with exit 1, so the window that asked never woke for the answer. The wait now looks again two seconds later, and a lock that lasts until the time limit exits 3 like any other timeout.
