### Added
- `hippo slack backfill` imports thread replies, not only the messages of the channel.
- It keeps under Slack's rate limits, waits when Slack says to, and prints a line for each page.
- When it stops, it says how to go on. A second run does not read a finished thread again.
- It ends with a count of the new messages, those here already and those that wait for review.

### Fixed
- On a shared store, a recall in a project now finds a message from a public channel or a public repository. The prompt hook does not add it.
- For store authors: `recallProjectSql` on `hippo-memory/store-kit` is the project filter of the recall search; a search with the new `ownProjectOnly` must leave public rows out. `runStoreConformance` checks both.
