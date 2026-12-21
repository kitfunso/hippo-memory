# Each recall trace keeps the id of its caller

Date: 2026-12-21
Status: accepted
Links: `src/db/migrations/v68.ts`; `src/store/sqlite/recall/recall-trace.ts`; hippo-enterprise `src/admin/queries.ts` (memory wall)

## Context

The team edition's memory wall shows who taught each memory, but not who recalled it. The audit log has the caller of each recall, with no memory ids. `recall_traces` has the memory ids of each recall, with no caller. Nothing links an audit recall row to its trace: they share only the tenant, a query hash and two separate clock reads.

## Decision

Migration v68 adds a nullable `actor TEXT` column to `recall_traces`. The five trace builders (api, mcp, cli and the two context paths) set it from `ctx.actor.subject`, the same id the audit log keeps for that call: an SSO subject, `api_key:<id>`, `cli` or `mcp`, never a name. `RecallTraceInput.actor` is optional, so store-kit stays additive. The 90-day trace prune also clears `actor` on traces it keeps because an outcome names them.

## Alternatives considered

- Memory ids in the audit recall row's metadata: the audit log feeds the SIEM export, so result lists would leave the store, and the metadata has no index on memory id.
- A trace id in the audit row's metadata: the trace write is fail-soft in its own step, CLI and context recalls write no audit row, and every report would need both rows.
- A side table in hippo-enterprise: the plugin has no hook on recall.

## Consequences

- A team report can say who recalled a memory and when, from one join: `recall_trace_results` to `recall_traces`.
- Traces written before v68 have no caller. A report counts them and names nobody.
- A store at v68 still opens on an older hippo: it only raises `user_version`, and its INSERT leaves `actor` null.
- The hippo-enterprise Postgres store needs the same column, from its generated schema and its own migration.

## Reconsider when

- A customer needs recall history per person past 90 days.
- The audit log gets memory-level rows for another reason.
