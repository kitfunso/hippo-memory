import { withReadSnapshot } from '../../../db/index.js';
import { tableColumns } from '../../../db/tables.js';
import {
  assembleDeliveryEvidence,
  type DeliveryCandidateRecord,
  type DeliveryEventRecord,
  type DeliveryEvidence,
  type DeliveryGap,
} from '../../../base/session/delivery-evidence.js';

/** What `readDeliveryEvidence` reads through: a node:sqlite `DatabaseSync` fits. */
export interface LedgerReadHandle {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
  exec(sql: string): void;
  readonly isTransaction: boolean;
}

const LEDGER_TABLE_SQL = `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'delivery_events'`;

function eventsSql(handle: LedgerReadHandle): string {
  const have = tableColumns(handle, 'delivery_events');
  const column = (name: string, alias: string) =>
    have.has(name) ? `${name} AS ${alias}` : `NULL AS ${alias}`;
  return `
  SELECT id, ts, event_type AS eventType, block_state AS blockState, session_state AS sessionState,
    duplicate_of AS duplicateOf, ${column('tool_use_id', 'toolUseId')}, ${column('failure_id', 'failureId')}
  FROM delivery_events
  WHERE tenant_id = ? AND session_id = ?
  ORDER BY ts, id
`;
}

const CANDIDATES_SQL = `
  SELECT c.event_id AS eventId, c.memory_id AS memoryId, c.source_store AS sourceStore,
    c.outcome AS outcome
  FROM delivery_candidates c JOIN delivery_events e ON e.id = c.event_id
  WHERE e.tenant_id = ? AND e.session_id = ?
    AND c.outcome IN ('emitted', 'reused')
  ORDER BY c.event_id, c.memory_id
`;

function rowsOf<Row>(
  handle: LedgerReadHandle,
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
 * lists no tool failure.
 */
export function readDeliveryEvidence(
  handle: LedgerReadHandle,
  tenantId: string,
  sessionId: string,
): DeliveryEvidence {
  return withReadSnapshot(handle, () => {
    if (handle.prepare(LEDGER_TABLE_SQL).all().length === 0) {
      const gaps: DeliveryGap[] = ['no-ledger-table'];
      return { ...assembleDeliveryEvidence({ tenantId, sessionId }, [], []), gaps };
    }
    const events = rowsOf<DeliveryEventRecord>(handle, eventsSql(handle), tenantId, sessionId);
    const candidates = rowsOf<DeliveryCandidateRecord>(handle, CANDIDATES_SQL, tenantId, sessionId);
    return assembleDeliveryEvidence({ tenantId, sessionId }, events, candidates);
  });
}
