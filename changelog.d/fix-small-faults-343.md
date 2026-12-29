### Fixed

- A Codex session's digest and its saved messages now carry the same session id.
- `hippo import` of an export no longer adds a second copy of a note with a lead-in that the store holds.
- `hippo import` no longer pins a note whose instruction is split over the lead-in and the text.
- `hippo rules build --deleted-folders` no longer resets the 14 days of the rule page reminder.
- `hippo rules build --deleted-folders` now reads a folder deleted after an earlier build from its start. A folder deleted just before the update keeps its older messages unread.
- On a shared team store, the recall tools over stdio MCP now keep to the project of the server's folder.
- A GitHub delivery from the wrong server no longer parks under the tenant its payload names.
- A deleted GitHub issue and its comments are now removed from recall.
