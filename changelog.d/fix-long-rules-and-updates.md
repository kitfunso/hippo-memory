### Fixed

- **A memory that was too long for the room left in the prompt hook block is now sent in part.** Hippo sends the end of the first such memory, after the mark `[start cut]`. This needs 200 tokens of room, and the cut memory takes 650 at most. Merged memories are never cut. Every memory that was sent before is still sent, and pinned rules do not change. HTTP and JSON readers of a context call with a prompt also get the cut text, with the same id. The stored memory does not change.
