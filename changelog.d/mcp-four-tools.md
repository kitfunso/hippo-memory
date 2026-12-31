### Added

- **An agent that has only hippo's MCP tools can now delete, replace and open one memory, and run the clean-up.** `hippo_forget`, `hippo_supersede` and `hippo_inspect` take one exact id and stay inside the caller's project, tenant and scopes. `hippo_sleep` runs one sleep at a time on the caller's own store and says what it did; with `dry_run` it only counts. A viewer key and `HIPPO_READ_ONLY=1` refuse the three that write.
- **`GET /v1/memories/:id` opens one memory over HTTP**, with its source, age, strength, uses and the reason why hippo keeps it.

No ledger row: the `fix:` commits under `src/` mend these tools before their first release.
