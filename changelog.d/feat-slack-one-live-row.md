### Fixed

- **One Slack message is one memory.** The import of old messages and the live events no longer store the same message twice.
- **Slack edits and deletes reach the memory.** An edit replaces the text. A delete removes every copy, and its markdown mirror goes at once, as for a deleted GitHub comment.
- **`hippo slack backfill` files under the tenant of the token's workspace.** It stops when that workspace has no tenant or `SLACK_TEAM_ID` names another one.

### Changed

- **In a channel shared with another company, a message from outside your workspace waits for review.**
- **Lines that Slack itself writes about a channel, such as "has joined the channel", are no longer stored.**
