### Security

- **A shared store no longer copies rows into the operator's own global store.** A store whose `config.json` sets `"sharedStore": true` now has no global write target. `hippo sleep` and `POST /v1/sleep` on it share nothing. `hippo share`, `hippo share --auto`, `hippo peers` and `hippo sync` in a shared folder, and `hippo_share` and `hippo_peers` over stdio MCP, now refuse and say the store is shared. A Context whose reach is marked shared gets the same. Promote on a shared store still promotes in place.
