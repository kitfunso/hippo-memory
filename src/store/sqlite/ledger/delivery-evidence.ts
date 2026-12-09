import { withReadSnapshot, type DatabaseSyncLike } from '../../../db/index.js';
import { tableColumns } from '../../../db/tables.js';
import {
  assembleDeliveryEvidence,
  type DeliveryCandidateRecord,
  type DeliveryEventRecord,
  type DeliveryEvidence,
  type DeliveryGap,
  type SessionLink,
} from '../../../base/session/delivery-evidence.js';

/** What `readDeliveryEvidence` reads through: a node:sqlite `DatabaseSync`, which reports
 * `isTransaction`, fits. A better-sqlite3 `Database` reports `inTransaction` instead and fits
 * {@link BetterSqliteReadHandle}. */
export interface LedgerReadHandle {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
  exec(sql: string): void;
  readonly isTransaction: boolean;
}

/** The better-sqlite3 shape `readDeliveryEvidence` also reads through: a `Database`, which
 * reports `inTransaction` where a {@link LedgerReadHandle} reports `isTransaction`. */
export interface BetterSqliteReadHandle {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
  exec(sql: string): void;
  readonly inTransaction: boolean;
}

function snapshotHandle(
  handle: LedgerReadHandle | BetterSqliteReadHandle,
): Pick<DatabaseSyncLike, 'exec' | 'isTransaction'> {
  return {
    exec: (sql) => handle.exec(sql),
    isTransaction: 'isTransaction' in handle ? handle.isTransaction : handle.inTransaction,
  };
}

const LEDGER_TABLE_SQL = `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'delivery_events'`;

function eventsSql(have: ReadonlySet<string>): string {
  const column = (name: string, alias: string) =>
    have.has(name) ? `${name} AS ${alias}` : `NULL AS ${alias}`;
  return `
  SELECT id, ts, event_type AS eventType, block_state AS blockState, session_state AS sessionState,
    duplicate_of AS duplicateOf, ${column('tool_use_id', 'toolUseId')}, ${column('failure_id', 'failureId')}
  FROM delivery_events
  WHERE tenant_id = ? AND session_id = ? AND event_type NOT IN ('session-link', 'delivery-confirm')
  ORDER BY ts, id
`;
}

const CONFIRMS_SQL = `
  SELECT confirms_event_id AS id FROM delivery_events
  WHERE tenant_id = ? AND session_id = ? AND event_type = 'delivery-confirm'
    AND duplicate_of IS NULL AND confirms_event_id IS NOT NULL
  ORDER BY ts, id
`;

const LINKS_SQL = `
  SELECT id AS eventId, ts, artifact_ref AS artifactRef FROM delivery_events
  WHERE tenant_id = ? AND session_id = ? AND event_type = 'session-link'
    AND duplicate_of IS NULL AND artifact_ref IS NOT NULL
  ORDER BY ts, id
`;

const CANDIDATES_SQL = `
  SELECT c.event_id AS eventId, c.memory_id AS memoryId, c.source_store AS sourceStore,
    c.outcome AS outcome
  FROM delivery_candidates c JOIN delivery_events e ON e.id = c.event_id
  WHERE e.tenant_id = ? AND e.session_id = ?
    AND c.outcome IN ('emitted', 'reused')
  ORDER BY c.event_id, c.memory_id
`;

function rowsOf<Row>(
  handle: LedgerReadHandle | BetterSqliteReadHandle,
  sql: string,
  tenantId: string,
  sessionId: string,
): Row[] {
  // SAFETY: each caller's SQL selects, under its own name, every key of the Row it asks for.
  return handle.prepare(sql).all(tenantId, sessionId) as Row[];
}

/**
 * What the ledger holds for one session: its events and the memories each delivered, read on one
 * snapshot and never written. A store without the ledger, or a session without rows, answers an
 * empty evidence that names the gap. A store from before schema 55 has no tool call columns and
 * lists no tool failure. `delivery-confirm` rows give the confirmations and `session-link` rows the
 * links; a store from before schema 66 has neither. The handle is a node:sqlite
 * {@link LedgerReadHandle} or a better-sqlite3 {@link BetterSqliteReadHandle}.
 */
export function readDeliveryEvidence(
  handle: LedgerReadHandle | BetterSqliteReadHandle,
  tenantId: string,
  sessionId: string,
): DeliveryEvidence {
  return withReadSnapshot(snapshotHandle(handle), () => {
    if (handle.prepare(LEDGER_TABLE_SQL).all().length === 0) {
      const gaps: DeliveryGap[] = ['no-ledger-table'];
      return { ...assembleDeliveryEvidence({ tenantId, sessionId }, [], []), gaps };
    }
    const have = tableColumns(handle, 'delivery_events');
    const events = rowsOf<DeliveryEventRecord>(handle, eventsSql(have), tenantId, sessionId);
    const candidates = rowsOf<DeliveryCandidateRecord>(handle, CANDIDATES_SQL, tenantId, sessionId);
    const linked = have.has('artifact_ref') && have.has('confirms_event_id');
    const confirms = linked
      ? rowsOf<{ id: number }>(handle, CONFIRMS_SQL, tenantId, sessionId).map((r) => r.id)
      : [];
    const links = linked ? rowsOf<SessionLink>(handle, LINKS_SQL, tenantId, sessionId) : [];
    return assembleDeliveryEvidence({ tenantId, sessionId }, events, candidates, {
      confirms,
      links,
    });
  });
}
