### Added

- **Recall over HTTP (`GET /v1/memories`) and MCP (`hippo_recall`) with no scope named now includes the restricted scopes the key is granted.** An admin key, the server's local key and a key with no grants recall as before. A named scope still returns that scope only. A grant never opens a personal scope. Rows stay inside the caller's tenant and project. A store adapter reads the new optional `grants` on `RecallSearchArgs` and on the default-deny `RecallScopeFilter`; one that ignores it returns no granted row. Context, assemble and the prompt hook follow later.
