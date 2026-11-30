### Added

- **`tools/list` now gives every MCP tool its four hints: `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`.** MCP clients and registries such as Glama read them to see which tools only read. Five tools write nothing and are marked read-only: `hippo_assemble`, `hippo_conflicts`, `hippo_drill`, `hippo_peers` and `hippo_status`. `hippo_recall`, `hippo_context` and `hippo_predict_baserate` are not marked read-only, because each writes (strength, audit or ledger rows). `hippo_resolve` is the only tool marked destructive. `tests/mcp/mcp-tool-annotations.test.ts` pins the hints.

### Documentation

- **The 13 MCP tools and their parameters now say what they do, when to use a sibling tool, what they read or write and what they return.** Each description in `src/surface/mcp/tools.ts` was checked against its handler. `hippo_resolve` says where `conflict_id` comes from, when to pick `forget` or `rejectLoser`, what the tombstone holds and that no MCP tool undoes a delete. `hippo_share` says it makes a separate copy, what the transfer score is and what a low score does. `hippo_status` no longer claims a last-consolidation time, which its handler never prints. Tool names and required lists are unchanged.

### Fixed

- **`hippo_remember` no longer lists a `pin` input.** Its handler never read it, because a tool must not pin a row from client input (`RememberOptions.local` in `src/api/memories/remember.ts`), so the field promised a pin that never happened. A client that still sends `pin` gets the same result as before: the field is ignored.
- **`hippo_predict_baserate` now names the real CLI commands when a class has no closed predictions.** It named `hippo_predict` and `hippo_predict_close`, which are not MCP tools; it now gives `hippo predict "<claim>" --class <c> --estimate N` and `hippo predict close <id> --state closed --actual N`.
