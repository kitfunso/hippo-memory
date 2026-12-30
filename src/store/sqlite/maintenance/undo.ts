// Takes a recorded write back in one transaction, and never over a value written since.
import { withWriteScope, type DatabaseSyncLike } from '../../../db/index.js';
import type { Cell, Change, Row, UndoResult } from '../../../base/ports/store/undo.js';
import { audit } from '../audit/audit-event.js';
import { liveColumns, quoted, type LiveColumn } from './change-recorder.js';

// Normal use writes a note's other columns each day, so only these say it is still as made.
const NOTE_COLUMNS = new Set(['id', 'content', 'lead_in', 'kind', 'source', 'scope', 'owner']);
const SQLITE_CONSTRAINT = 19;

/** A row this undo put back or set back, and how to take that out again. */
interface Put {
  readonly table: string;
  readonly key: Row;
  readonly drop: () => void;
}

interface Run {
  readonly db: DatabaseSyncLike;
  readonly columns: Map<string, LiveColumn[]>;
  readonly lost: Set<string>;
  readonly puts: Put[];
  readonly missed: Map<string, number>;
}

const miss = (run: Run, table: string): void => {
  run.missed.set(table, (run.missed.get(table) ?? 0) + 1);
};

/** `"a" IS ? AND "b" IS ?` and its values, byte for byte whatever the column's collation. */
function same(row: Row, join = ' AND '): { sql: string; values: Cell[] } {
  const names = Object.keys(row);
  return {
    sql: names.map((n) => `${quoted(n)} IS ? COLLATE BINARY`).join(join),
    values: names.map((n) => row[n]),
  };
}

function pick(row: Row, columns: readonly LiveColumn[]): Row {
  return Object.fromEntries(columns.filter((c) => c.name in row).map((c) => [c.name, row[c.name]]));
}

function holds(db: DatabaseSyncLike, table: string, row: Row): boolean {
  const where = same(row);
  const sql = `SELECT 1 FROM ${quoted(table)} WHERE ${where.sql}`;
  return db.prepare(sql).get(...where.values) !== undefined;
}

function remove(db: DatabaseSyncLike, table: string, row: Row): number {
  const where = same(row);
  const sql = `DELETE FROM ${quoted(table)} WHERE ${where.sql}`;
  return Number(db.prepare(sql).run(...where.values).changes);
}

function set(db: DatabaseSyncLike, table: string, key: Row, to: Row): void {
  const names = Object.keys(to);
  const where = same(key);
  const assign = names.map((n) => `${quoted(n)} = ?`).join();
  db.prepare(`UPDATE ${quoted(table)} SET ${assign} WHERE ${where.sql}`).run(
    ...names.map((n) => to[n]),
    ...where.values,
  );
}

/** The columns that show a made row is as the write left it. */
function guardColumns(table: string, columns: readonly LiveColumn[]): LiveColumn[] {
  if (table === 'memories') return columns.filter((c) => c.pk > 0 || NOTE_COLUMNS.has(c.name));
  // The command stamps the archive row's clean-up time itself after the commit.
  if (table === 'raw_archive') return columns.filter((c) => c.pk > 0);
  return columns.filter((c) => c.pk > 0 || /CHAR|CLOB|TEXT/i.test(c.type));
}

function takeMade(run: Run, table: string, made: Row, key: Row): boolean {
  const guard = pick(made, guardColumns(table, run.columns.get(table) ?? []));
  return remove(run.db, table, guard) > 0 || !holds(run.db, table, key);
}

function putGone(run: Run, table: string, row: Row, key: Row): boolean {
  if (holds(run.db, table, key)) {
    return holds(run.db, table, pick(row, guardColumns(table, run.columns.get(table) ?? [])));
  }
  const names = Object.keys(row);
  const sql = `INSERT INTO ${quoted(table)} (${names.map(quoted).join()}) VALUES (${names.map(() => '?').join()})`;
  run.db.prepare(sql).run(...names.map((n) => row[n]));
  run.puts.push({ table, key, drop: () => void remove(run.db, table, key) });
  return true;
}

function sameCell(a: Cell, b: Cell): boolean {
  if (a instanceof Uint8Array && b instanceof Uint8Array) return Buffer.from(a).equals(b);
  return a === b;
}

function putBefore(run: Run, table: string, before: Row, after: Row, key: Row): boolean {
  const moved = Object.keys(after).filter((n) => !sameCell(before[n], after[n]));
  if (moved.length === 0) return true;
  const where = same(key);
  const asked = moved.map(
    (n, i) => `${quoted(n)} IS ? COLLATE BINARY AS a${i}, ${quoted(n)} IS ? COLLATE BINARY AS b${i}`,
  );
  const found = run.db
    .prepare(`SELECT ${asked.join()} FROM ${quoted(table)} WHERE ${where.sql}`)
    .get(...moved.flatMap((n) => [after[n], before[n]]), ...where.values);
  if (found === undefined) return false;
  const back = moved.filter((_, i) => Number(found[`a${i}`]) === 1);
  if (back.length > 0) {
    const values = (row: Row): Row => Object.fromEntries(back.map((n) => [n, row[n]]));
    const oldKey = { ...key, ...pick(values(before), keyColumns(run, table)) };
    set(run.db, table, key, values(before));
    run.puts.push({ table, key: oldKey, drop: () => set(run.db, table, oldKey, values(after)) });
  }
  return moved.every((_, i) => Number(found[`a${i}`]) === 1 || Number(found[`b${i}`]) === 1);
}

function keyColumns(run: Run, table: string): LiveColumn[] {
  return (run.columns.get(table) ?? []).filter((c) => c.pk > 0);
}

/** `row` cut to the columns the store still has; the rest are noted as lost. */
function known(run: Run, table: string, row: Row): Row {
  const columns = run.columns.get(table) ?? [];
  for (const name of Object.keys(row)) {
    if (!columns.some((c) => c.name === name)) run.lost.add(`${table}.${name}`);
  }
  return pick(row, columns);
}

function takeBack(run: Run, tenantId: string, change: Change): boolean {
  const { table } = change;
  if (!run.columns.has(table)) run.columns.set(table, liveColumns(run.db, table));
  const row = 'made' in change ? change.made : 'gone' in change ? change.gone : change.after;
  const keys = keyColumns(run, table);
  const key = pick(row, keys);
  // No table, or a key column gone: a partial key could reach other rows.
  if (keys.length === 0 || Object.keys(key).length < keys.length) return false;
  if ('tenant_id' in row && row.tenant_id !== tenantId) return false;
  if ('made' in change) return takeMade(run, table, known(run, table, change.made), key);
  if ('gone' in change) return putGone(run, table, known(run, table, change.gone), key);
  const before = known(run, table, change.before);
  return putBefore(run, table, before, known(run, table, change.after), key);
}

function refused(error: unknown): boolean {
  if (!(error instanceof Error) || !('errcode' in error)) return false;
  return (Number(error.errcode) & 0xff) === SQLITE_CONSTRAINT;
}

function lacksParent(db: DatabaseSyncLike, { table, key }: Put): boolean {
  // SAFETY: foreign_key_list answers one row per column of each key of the table.
  const links = db.prepare(`PRAGMA foreign_key_list(${quoted(table)})`).all() as Array<{
    id: number;
    table: string;
    from: string;
    to: string;
  }>;
  const where = same(key);
  return [...new Set(links.map((l) => l.id))].some((id) => {
    const parts = links.filter((l) => l.id === id);
    const set = parts.map((p) => `c.${quoted(p.from)} IS NOT NULL`).join(' AND ');
    const match = parts.map((p) => `p.${quoted(p.to)} = c.${quoted(p.from)}`).join(' AND ');
    const sql =
      `SELECT 1 FROM (SELECT * FROM ${quoted(table)} WHERE ${where.sql}) AS c WHERE ${set} ` +
      `AND NOT EXISTS (SELECT 1 FROM ${quoted(parts[0].table)} AS p WHERE ${match})`;
    return db.prepare(sql).get(...where.values) !== undefined;
  });
}

/** Takes out what went in with no parent, until none is left; a deferred key would fail the commit. */
function dropOrphans(run: Run): void {
  for (let puts = run.puts; ;) {
    const check = run.db.prepare('PRAGMA foreign_key_check').all() as Array<{ table: string }>;
    const flagged = new Set(check.map((row) => row.table));
    const orphans = puts.filter((put) => flagged.has(put.table) && lacksParent(run.db, put));
    if (orphans.length === 0) return;
    for (const put of orphans) {
      put.drop();
      miss(run, put.table);
    }
    puts = puts.filter((put) => !orphans.includes(put));
  }
}

/** Takes `changes` back, last first, and logs one row with counts. A row the store refuses, or one
 * with no parent, stays out and is counted. */
export function undoChanges(
  db: DatabaseSyncLike,
  tenantId: string,
  changes: readonly Change[],
  actor: string,
): UndoResult {
  return withWriteScope(db, 'undo_changes', () => {
    db.exec('PRAGMA defer_foreign_keys = ON');
    const run: Run = { db, columns: new Map(), lost: new Set(), puts: [], missed: new Map() };
    for (const change of changes.toReversed()) {
      try {
        const back = withWriteScope(db, 'undo_row', () => takeBack(run, tenantId, change));
        if (!back) miss(run, change.table);
      } catch (error) {
        if (!refused(error)) throw error;
        miss(run, change.table);
      }
    }
    dropOrphans(run);
    const missed = Object.fromEntries(run.missed);
    const restored = changes.length - [...run.missed.values()].reduce((a, b) => a + b, 0);
    audit(db, 'undo', { tenantId, actor, metadata: { restored, missed } });
    return { restored, missed, lostColumns: [...run.lost] };
  });
}
