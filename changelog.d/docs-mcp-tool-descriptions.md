### Added

- **`tools/list` now gives every MCP tool its four hints: `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`.** MCP clients and registries such as Glama read them to see which tools only read. Five tools write nothing and are marked read-only: `hippo_assemble`, `hippo_conflicts`, `hippo_drill`, `hippo_peers` and `hippo_status`. `hippo_recall`, `hippo_context` and `hippo_predict_baserate` are not marked read-only, because each writes (strength, audit or ledger rows). `hippo_resolve` is the only tool marked destructive. `tests/mcp/mcp-tool-annotations.test.ts` pins the hints.

### Documentation

- **The 13 MCP tools and their parameters now say what they do, when to use a sibling tool, what they read or write and what they return.** Each description in `src/surface/mcp/tools.ts` was checked against its handler. `hippo_resolve` says where `conflict_id` comes from, when to pick `forget` or `rejectLoser`, what the tombstone holds and that no MCP tool undoes a delete. `hippo_share` says it makes a separate copy, what the transfer score is and what a low score does. `hippo_status` no longer claims a last-consolidation time, which its handler never prints. `hippo_remember` says its `pin` input is accepted but not applied, as the handler reads no `pin`. Tool names, input types, required lists and handlers are unchanged.
