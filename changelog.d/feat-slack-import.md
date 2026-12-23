### Added
- `hippo slack backfill` imports thread replies, not only the messages of the channel.
- It keeps under Slack's rate limits, waits when Slack says to, and prints a line for each page.
- When it stops, it says how to go on. A second run does not read a finished thread again.
- It ends with a count of the new messages, those here already and those that wait for review.

### Fixed
- On a shared store, a message from a public channel or a public repository is now found over MCP in each project. Rows saved before this release stay as they are.
