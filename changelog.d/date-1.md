### Changed

- **Every printed memory shows the day its words were saved.** `hippo recall` prints `(saved 20 Nov 2026)` after the text. `hippo context`, the prompt hook and the MCP recall and context tools print the short form `20Nov26`, and the token budget counts it before the memories are picked. A joined memory shows the day of its oldest source. A memory of an unknown day shows none: one that an older release joined, one that hippo wrote from older memories, a Slack text that was edited, or a GitHub text that GitHub marks as updated, which a comment does too. The drill and conflict tools and `hippo resolve` show it too. The JSON of `hippo recall`, of `hippo context`, of `hippo drill` and of `GET /v1/memories` gains the field `savedOn`.

No ledger row: a printed detail that was missing, not a wrong result.
