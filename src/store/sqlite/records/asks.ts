// hippo.db's Asks group: the questions agents put to Keith, kept apart from the card tables.

import { withWriteScope, type DatabaseSyncLike } from '../../../db/index.js';
import { NotFoundError, BadRequestError, ForbiddenError } from '../../../base/errors/api-errors.js';
import {
  checkedAsk,
  checkedReason,
  checkedReply,
  type Ask,
  type AskCreate,
  type AskKind,
  type AskStatus,
  type CheckedAsk,
} from '../../../base/records/ask.js';
import type { BoardCaller } from '../../../base/records/board-caller.js';
import type {
  AskAnswer,
  AskAnswerInput,
  AskListQuery,
  Asks,
} from '../../../base/ports/store/asks.js';
import { assertTenantId } from '../../../base/scope/tenant-id.js';
import { isJsonString } from '../../../base/util/json.js';
import { parseStoredJson, warnDamagedColumn } from '../../../base/util/stored-json.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import type { OnHandle } from '../runtime/open.js';
import { openStore } from '../runtime/handles.js';
import { bound, type Bodies } from '../runtime/bound.js';
import { handleNow, handleStamp } from '../runtime/handle-clock.js';
import { appendAuditEvents } from '../audit/audit.js';
import { auditBoardWrite, readCardRow, unknownCard } from './card-rows.js';

// SAFETY: every read cast to this row selects ASK_COLUMNS; scripts/checks/check-row-casts.mjs proves it.
// The kind and status columns only ever hold the values of their CHECKs.
interface AskRow {
  id: number;
  kind: AskKind;
  question: string;
  context: string | null;
  options: string;
  pick: string | null;
  yes_line: string | null;
  session_name: string;
  card_id: string | null;
  status: AskStatus;
  answer: string | null;
  answered_by: string | null;
  created_at: string;
  answered_at: string | null;
  picked_at: string | null;
  reminded_at: string | null;
  waiter_at: string | null;
}

const ASK_COLUMNS =
  'id, kind, question, context, options, pick, yes_line, session_name, card_id, status, answer, ' +
  'answered_by, created_at, answered_at, picked_at, reminded_at, waiter_at';

/** A malformed stored options list warns and reads back as no options. */
function storedOptions(row: AskRow): string[] {
  const site = { table: 'agent_asks', id: row.id, column: 'options' };
  const parsed = parseStoredJson(site, row.options);
  if (Array.isArray(parsed) && parsed.every(isJsonString)) return parsed;
  if (parsed !== undefined) warnDamagedColumn(site, 'wrong shape');
  return [];
}

function rowToAsk(row: AskRow): Ask {
  return {
    id: row.id,
    kind: row.kind,
    question: row.question,
    context: row.context,
    options: storedOptions(row),
    pick: row.pick,
    yesLine: row.yes_line,
    sessionName: row.session_name,
    cardId: row.card_id,
    status: row.status,
    answer: row.answer,
    answeredBy: row.answered_by,
    createdAt: row.created_at,
    answeredAt: row.answered_at,
    pickedAt: row.picked_at,
    remindedAt: row.reminded_at,
    waiterAt: row.waiter_at,
  };
}

function readAsk(db: DatabaseSyncLike, tenantId: string, id: number): Ask | null {
  const row = cachedStatement(
    db,
    `SELECT ${ASK_COLUMNS} FROM agent_asks WHERE id = ? AND tenant_id = ?`,
  ).get(id, tenantId) as AskRow | undefined;
  return row ? rowToAsk(row) : null;
}

const unknownAsk = (id: number): Error => new NotFoundError(`unknown ask id: ${id}`);

// A window id of an agent host; free text of this shape is not expected.
const HOST_WINDOW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether an audit row of the tenant's board names `window` as the window that wrote it. */
function windowOnBoard(db: DatabaseSyncLike, tenantId: string, window: string): boolean {
  // CASE, not AND: one damaged row must not make json_extract throw.
  const row = cachedStatement(
    db,
    `SELECT 1 FROM audit_log WHERE tenant_id = ?
       AND op IN ('card_ask_create', 'card_ask_close', 'card_create', 'card_claim')
       AND CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.window') END = ?
     LIMIT 1`,
  ).get(tenantId, window);
  return row !== undefined;
}

/** A question from before the create row existed still tells whose its id is. */
function askedBeforeTheLog(db: DatabaseSyncLike, tenantId: string, window: string): boolean {
  if (!HOST_WINDOW_ID.test(window)) return false;
  const row = cachedStatement(
    db,
    `SELECT 1 FROM agent_asks a WHERE a.tenant_id = ? AND a.session_id = ?
       AND NOT EXISTS (SELECT 1 FROM audit_log l WHERE l.tenant_id = a.tenant_id
         AND l.op = 'card_ask_create' AND l.target_id = CAST(a.id AS TEXT))
     LIMIT 1`,
  ).get(tenantId, window);
  return row !== undefined;
}

/** Throws when a window asks under the id of another window of the tenant. */
function refuseForeignWindow(
  db: DatabaseSyncLike,
  tenantId: string,
  sessionId: string,
  windows: readonly string[],
): void {
  const [own] = windows;
  if (own === undefined || windows.includes(sessionId)) return;
  const known =
    windowOnBoard(db, tenantId, sessionId) || askedBeforeTheLog(db, tenantId, sessionId);
  if (!known) return;
  throw new ForbiddenError(
    `The session id ${sessionId} belongs to another window on this board. ` +
      `Use the id of this window: --session ${own}`,
  );
}

function insertAsk(db: DatabaseSyncLike, tenantId: string, ask: CheckedAsk): number {
  const result = cachedStatement(
    db,
    `INSERT INTO agent_asks (tenant_id, session_id, session_name, card_id, kind, question, context,
       options, pick, yes_line, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
  ).run(
    tenantId,
    ask.sessionId,
    ask.sessionName,
    ask.cardId,
    ask.kind,
    ask.question,
    ask.context,
    JSON.stringify(ask.options),
    ask.pick,
    ask.yesLine,
    handleStamp(db),
  );
  return Number(result.lastInsertRowid);
}

/** Opens an ask; an existing `cardId` only links it, and no card row changes. */
function createAsk(
  db: DatabaseSyncLike,
  tenantId: string,
  input: AskCreate,
  caller?: BoardCaller,
): Ask {
  assertTenantId('createAsk', tenantId);
  const ask = checkedAsk(input);
  return withWriteScope(db, 'create_ask', () => {
    if (ask.cardId !== null && readCardRow(db, tenantId, ask.cardId) === null) {
      throw unknownCard(ask.cardId);
    }
    refuseForeignWindow(db, tenantId, ask.sessionId, caller?.windows ?? []);
    const id = insertAsk(db, tenantId, ask);
    const row = { op: 'card_ask_create', targetId: String(id), kind: ask.kind } as const;
    auditBoardWrite(db, tenantId, caller, row);
    return readAsk(db, tenantId, id)!;
  });
}

/** The lane's asks, oldest first: open, or answered and not yet read by the waiter. */
function listOpenAsks(
  db: DatabaseSyncLike,
  tenantId: string,
  { sessionId, all, limit }: AskListQuery,
): Ask[] {
  assertTenantId('listOpenAsks', tenantId);
  const rows = cachedStatement(
    db,
    `SELECT ${ASK_COLUMNS} FROM agent_asks
     WHERE tenant_id = ? AND (? IS NULL OR session_id = ?)
       AND (? = 1 OR (status IN ('open', 'answered') AND (status = 'open' OR picked_at IS NULL)))
     ORDER BY created_at, id LIMIT ?`,
  ).all(tenantId, sessionId ?? null, sessionId ?? null, all ? 1 : 0, limit) as AskRow[];
  return rows.map(rowToAsk);
}

/** The text a reply stores: a tapped label must be one of the ask's options; words fit any
 * ask that takes a reply. */
function answerText(ask: Ask, reply: AskAnswerInput['reply']): string {
  if (reply.text !== undefined) return reply.text;
  if (!ask.options.includes(reply.option)) {
    const takes = ask.options.length === 0 ? 'words only' : `one of: ${ask.options.join(', ')}`;
    throw new BadRequestError(`option must be ${takes}`);
  }
  return reply.option;
}

/** The first answer to an open ask, with its audit row, in one write; a later one finds it taken. */
function answerAsk(
  db: DatabaseSyncLike,
  tenantId: string,
  id: number,
  { reply: raw, by, actor }: AskAnswerInput,
): AskAnswer {
  assertTenantId('answerAsk', tenantId);
  const reply = checkedReply(raw);
  return withWriteScope(db, 'answer_ask', () => {
    const ask = readAsk(db, tenantId, id);
    if (ask === null) throw unknownAsk(id);
    if (ask.kind === 'gpu') return { outcome: 'typed', ask };
    if (ask.status !== 'open') return { outcome: 'taken', ask };
    const result = cachedStatement(
      db,
      `UPDATE agent_asks SET status = 'answered', answer = ?, answered_by = ?, answered_at = ?
       WHERE id = ? AND tenant_id = ? AND status = 'open'`,
    ).run(answerText(ask, reply), by, handleStamp(db), id, tenantId);
    const stored = readAsk(db, tenantId, id)!;
    if (Number(result.changes ?? 0) === 0) return { outcome: 'taken', ask: stored };
    const metadata = { kind: ask.kind, form: reply.text === undefined ? 'option' : 'text' };
    appendAuditEvents(db, [
      { tenantId, actor, op: 'card_ask_answer', targetId: String(id), metadata },
    ]);
    return { outcome: 'answered', ask: stored };
  });
}

// The lane calls a waiter offline after 90 s; a beat each 20 s keeps it live without a write per 2 s poll.
const WAITER_BEAT_MS = 20_000;

/** One waiter check: it writes only when the beat is due or an answer waits to be read, and the
 * answered ask is stamped read in the same statement. */
function waiterCheckAsk(db: DatabaseSyncLike, tenantId: string, id: number): Ask {
  assertTenantId('waiterCheckAsk', tenantId);
  return withWriteScope(db, 'ask_waiter_check', () => {
    const now = handleNow(db);
    const stamp = now.toISOString();
    cachedStatement(
      db,
      `UPDATE agent_asks
       SET waiter_at = ?, picked_at = CASE WHEN status = 'answered' THEN COALESCE(picked_at, ?) ELSE picked_at END
       WHERE id = ? AND tenant_id = ?
         AND (waiter_at IS NULL OR waiter_at < ? OR (status = 'answered' AND picked_at IS NULL))`,
    ).run(stamp, stamp, id, tenantId, new Date(now.getTime() - WAITER_BEAT_MS).toISOString());
    const ask = readAsk(db, tenantId, id);
    if (ask === null) throw unknownAsk(id);
    return ask;
  });
}

/** The ids that own an ask: the one it was asked under, and the window the create row names. */
function askOwners(db: DatabaseSyncLike, tenantId: string, id: number): string[] {
  // SAFETY: the two columns are the names selected.
  const row = cachedStatement(
    db,
    `SELECT a.session_id AS session, (
         SELECT CASE WHEN json_valid(l.metadata_json) THEN json_extract(l.metadata_json, '$.window') END
         FROM audit_log l WHERE l.tenant_id = a.tenant_id AND l.op = 'card_ask_create'
           AND l.target_id = CAST(a.id AS TEXT) LIMIT 1
       ) AS asker
     FROM agent_asks a WHERE a.id = ? AND a.tenant_id = ?`,
  ).get(id, tenantId) as { session: string; asker: string | null };
  return row.asker === null ? [row.session] : [row.session, row.asker];
}

/** Throws when a known window that did not ask the question closes it without `anyWindow`. */
function refuseOtherWindow(
  db: DatabaseSyncLike,
  tenantId: string,
  ask: Ask,
  { windows = [], anyWindow }: Parameters<Asks['close']>[2],
): void {
  if (windows.length === 0 || anyWindow === true) return;
  const owners = askOwners(db, tenantId, ask.id);
  if (windows.some((window) => owners.includes(window))) return;
  throw new ForbiddenError(
    `Question ${ask.id} belongs to the window "${ask.sessionName}" (session ${owners[0]}), ` +
      'so it stays open.',
  );
}

/** Closes an open ask and audits it; an ask that is no longer open is returned as it is. */
function closeAsk(
  db: DatabaseSyncLike,
  tenantId: string,
  id: number,
  input: Parameters<Asks['close']>[2],
): Ask {
  assertTenantId('closeAsk', tenantId);
  const { reason, actor, windows, anyWindow } = input;
  const why = reason === undefined ? undefined : checkedReason(reason);
  return withWriteScope(db, 'close_ask', () => {
    const ask = readAsk(db, tenantId, id);
    if (ask === null) throw unknownAsk(id);
    if (ask.status !== 'open') return ask;
    refuseOtherWindow(db, tenantId, ask, input);
    cachedStatement(
      db,
      `UPDATE agent_asks SET status = 'closed' WHERE id = ? AND tenant_id = ? AND status = 'open'`,
    ).run(id, tenantId);
    // JSON.stringify leaves an undefined field out of the row.
    const metadata = {
      kind: ask.kind,
      reason: why,
      window: windows?.[0],
      anyWindow: anyWindow === true ? true : undefined,
    };
    appendAuditEvents(db, [
      { tenantId, actor, op: 'card_ask_close', targetId: String(id), metadata },
    ]);
    return readAsk(db, tenantId, id)!;
  });
}

/** The one write that stamps a reminder: a second waiter finds `reminded_at` set and stamps nothing. */
function remindAsk(db: DatabaseSyncLike, tenantId: string, id: number, afterMs: number): boolean {
  assertTenantId('remindAsk', tenantId);
  return withWriteScope(db, 'remind_ask', () => {
    const now = handleNow(db);
    const result = cachedStatement(
      db,
      `UPDATE agent_asks SET reminded_at = ?
       WHERE id = ? AND tenant_id = ? AND status = 'open' AND reminded_at IS NULL AND created_at <= ?`,
    ).run(now.toISOString(), id, tenantId, new Date(now.getTime() - afterMs).toISOString());
    return Number(result.changes ?? 0) > 0;
  });
}

const asksBodies: Bodies<Asks> = {
  create: createAsk,
  listOpen: listOpenAsks,
  answer: answerAsk,
  waiterCheck: waiterCheckAsk,
  close: closeAsk,
  remind: remindAsk,
};

export function sqliteAsks(on: OnHandle): Asks {
  return bound(on, asksBodies, openStore);
}
