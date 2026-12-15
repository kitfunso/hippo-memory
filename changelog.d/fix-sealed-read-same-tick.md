### Fixed

- **A sealed read of a closed store now sees a write that keeps the file size and lands in the same file-time tick as the write before it.** File times move once per kernel tick (3.97 ms on WSL 6.6), so such a write left the size and every time as they were, and the read kept the rows from before it. A sealed open now waits out the tick of the store's last write (at most 16 ms, and only when that write is that recent) before it takes the stamp the read is checked against, so any later write moves the times.
