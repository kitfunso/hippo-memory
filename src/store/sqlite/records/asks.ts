// hippo.db's Asks group: the questions agents put to Keith, kept apart from the card tables.

import { withWriteScope, type DatabaseSyncLike } from '../../../db/index.js';
import { NotFoundError, BadRequestError } from '../../../base/errors/api-errors.js';
import {
  checkedAsk,
  checkedReason,
  checkedReply,
  type Ask,
  type AskCreate,
  type AskKind,
  type AskStatus,
} from '../../../base/records/ask.js';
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
import { readCardRow, unknownCard } from './card-rows.js';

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

/** Opens an ask; an existing `cardId` only links it, and no card row changes. */
function createAsk(db: DatabaseSyncLike, tenantId: string, input: AskCreate): Ask {
  assertTenantId('createAsk', tenantId);
  const ask = checkedAsk(input);
  return withWriteScope(db, 'create_ask', () => {
    if (ask.cardId !== null && readCardRow(db, tenantId, ask.cardId) === null) {
      throw unknownCard(ask.cardId);
    }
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
    return readAsk(db, tenantId, Number(result.lastInsertRowid))!;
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

/** Closes an open ask and audits it; an ask that is no longer open is returned as it is. */
function closeAsk(
  db: DatabaseSyncLike,
  tenantId: string,
  id: number,
  { reason, actor }: Parameters<Asks['close']>[2],
): Ask {
  assertTenantId('closeAsk', tenantId);
  const why = reason === undefined ? undefined : checkedReason(reason);
  return withWriteScope(db, 'close_ask', () => {
    const ask = readAsk(db, tenantId, id);
    if (ask === null) throw unknownAsk(id);
    const result = cachedStatement(
      db,
      `UPDATE agent_asks SET status = 'closed' WHERE id = ? AND tenant_id = ? AND status = 'open'`,
    ).run(id, tenantId);
    if (Number(result.changes ?? 0) === 0) return ask;
    // JSON.stringify leaves a missing reason out of the row.
    const metadata = { kind: ask.kind, reason: why };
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
