### Fixed

- **A daily sleep on a large store does less work.** Each sleep saves a new strength for most memories, because strength drops a little every day. It saved each one by rewriting the whole row and its memory file: on a 50,000-memory store, about 33,000 files a day. A save that keeps the strength in the same 0.01 band now updates only the strength column, so the file is rewritten only when its strength moves into a new band. Saved strengths stay exact, so recall order and which memories decay away do not change.
