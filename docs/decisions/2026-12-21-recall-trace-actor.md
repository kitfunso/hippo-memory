# Each recall trace keeps the id of its caller

Date: 2026-12-21
Status: accepted
Links: `src/db/migrations/v69.ts`; `src/store/sqlite/recall/recall-trace.ts`; hippo-enterprise `src/admin/queries.ts` (memory wall)

## Context

The team edition's memory wall shows who taught each memory, but not who recalled it. The audit log has the caller of each recall, with no memory ids. `recall_traces` has the memory ids of each recall, with no caller. Nothing links an audit recall row to its trace: they share only the tenant, a query hash and two separate clock reads.

## Decision

Migration v69 adds a nullable `actor TEXT` column to `recall_traces`. The five trace builders (api, mcp, cli and the two context paths) set it from `callerOf(ctx).actor`, the seam the audit row uses: an SSO subject, `api_key:<id>`, `localhost:cli`, `connector:<name>`, `cli` or `mcp`, never a name. `RecallTraceInput.actor` is optional, so store-kit stays additive. The id lives as long as its trace. Audit rows differ, because `hippo audit prune` clears them. The only trace prune runs inside the delivery ledger, which is off by default, and the hippo-enterprise Postgres store has no trace prune.

## Alternatives considered

- Memory ids in the audit recall row's metadata: the audit log feeds the SIEM export, so result lists would leave the store, and the metadata has no index on memory id.
- A trace id in the audit row's metadata: the trace write is fail-soft in its own step, context recalls write no audit row (`context.ts:198`, `:236`), and every report would need both rows.
- A side table in hippo-enterprise: the plugin has no hook on recall.

## Consequences

- A team report can say who recalled a memory and when, from one join: `recall_trace_results` to `recall_traces`.
- Traces written before v69 have no caller. A report counts them and names nobody.
- The upgrade is one way. hippo-enterprise 0.4.6 refuses a store above v67 on SQLite and on Postgres, so back up hippo.db before you upgrade; to roll back, restore that copy. Core 3.26 alone still opens a v69 store, but takes the slow open on every request.
- The hippo-enterprise Postgres store needs the same column, from its generated schema and its own migration.

## Reconsider when

- A customer asks to clear one person's recall history, or to limit how long it stays.
- The audit log gets memory-level rows for another reason.
