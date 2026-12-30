// Takes a recorded write back in one transaction, and never over a value written since.
import { isDeepStrictEqual } from 'node:util';
import { withWriteScope, type DatabaseSyncLike } from '../../../db/index.js';
import type { Change, Row, UndoResult } from '../../../base/ports/store/undo.js';
import { audit } from '../audit/audit-event.js';
import { liveColumns, quoted } from './change-recorder.js';

// Normal use writes a note's other columns each day, so only these say it is still as made.
const NOTE_COLUMNS = ['id', 'content', 'lead_in', 'kind', 'source', 'scope', 'owner'];
// Daily work rewrites these and they hold nothing a person wrote: a newer value there is no loss.
const DAILY_COLUMNS = new Set(
  [
    'updated_at strength half_life_days last_retrieved retrieval_count confidence schema_fit',
    'outcome_score outcome_positive outcome_negative conflicts_with_json duplicate_hash',
    'summary_dirty descendant_count earliest_at latest_at last_rebuilt_at rebuild_count',
  ]
    .join(' ')
    .split(' '),
);
const SQLITE_CONSTRAINT = 19;

interface Table {
  readonly name: string;
  readonly columns: readonly string[];
  readonly keys: readonly string[];
  /** The columns that show a made row is as the write left it. */
  readonly guard: readonly string[];
}

/** A row this undo put back or set back, and how to take that out again. */
interface Put {
  readonly table: string;
  readonly key: Row;
  readonly drop: () => void;
}

interface Run {
  readonly db: DatabaseSyncLike;
  readonly tables: Map<string, Table>;
  readonly lost: Set<string>;
  readonly puts: Put[];
}

function tableOf(db: DatabaseSyncLike, name: string): Table {
  const columns = liveColumns(db, name);
  const keys = columns.filter((c) => c.pk > 0).map((c) => c.name);
  const text = columns.filter((c) => c.pk > 0 || /CHAR|CLOB|TEXT/i.test(c.type)).map((c) => c.name);
  // The command stamps the archive row's clean-up time itself after the commit.
  const guard = name === 'memories' ? NOTE_COLUMNS : name === 'raw_archive' ? keys : text;
  return { name, columns: columns.map((c) => c.name), keys, guard };
}

const pick = (row: Row, names: readonly string[]): Row =>
  Object.fromEntries(names.filter((n) => n in row).map((n) => [n, row[n]]));

/** `"a" IS ? AND "b" IS ?` and its values, byte for byte whatever the column's collation. */
function matching(row: Row) {
  const names = Object.keys(row);
  const sql = names.map((n) => `${quoted(n)} IS ? COLLATE BINARY`).join(' AND ');
  return { sql, values: names.map((n) => row[n]) };
}

function holds(db: DatabaseSyncLike, table: string, row: Row): boolean {
  const where = matching(row);
  const sql = `SELECT 1 FROM ${quoted(table)} WHERE ${where.sql}`;
  return db.prepare(sql).get(...where.values) !== undefined;
}

function remove(db: DatabaseSyncLike, table: string, row: Row): number {
  const where = matching(row);
  const sql = `DELETE FROM ${quoted(table)} WHERE ${where.sql}`;
  return Number(db.prepare(sql).run(...where.values).changes);
}

function set(db: DatabaseSyncLike, table: string, key: Row, to: Row): void {
  const where = matching(key);
  const assign = Object.keys(to).map((n) => `${quoted(n)} = ?`);
  const sql = `UPDATE ${quoted(table)} SET ${assign.join()} WHERE ${where.sql}`;
  db.prepare(sql).run(...Object.values(to), ...where.values);
}

function takeMade(run: Run, table: Table, made: Row, key: Row): boolean {
  const asMade = pick(made, table.guard);
  return remove(run.db, table.name, asMade) > 0 || !holds(run.db, table.name, key);
}

function putGone(run: Run, table: Table, row: Row, key: Row): boolean {
  const { db } = run;
  if (holds(db, table.name, key)) return holds(db, table.name, pick(row, table.guard));
  const names = Object.keys(row);
  const marks = names.map(() => '?').join();
  const sql = `INSERT INTO ${quoted(table.name)} (${names.map(quoted).join()}) VALUES (${marks})`;
  db.prepare(sql).run(...Object.values(row));
  run.puts.push({ table: table.name, key, drop: () => void remove(db, table.name, key) });
  return true;
}

/** Sets back each changed column that still holds what the write put there. */
function putBefore(run: Run, table: Table, before: Row, after: Row, key: Row): boolean {
  const moved = Object.keys(after).filter((n) => !isDeepStrictEqual(before[n], after[n]));
  if (moved.length === 0) return true;
  const where = matching(key);
  const asked = moved.map(
    (n, i) =>
      `${quoted(n)} IS ? COLLATE BINARY AS a${i}, ${quoted(n)} IS ? COLLATE BINARY AS b${i}`,
  );
  const found = run.db
    .prepare(`SELECT ${asked.join()} FROM ${quoted(table.name)} WHERE ${where.sql}`)
    .get(...moved.flatMap((n) => [after[n], before[n]]), ...where.values);
  if (found === undefined) return false;
  const back = moved.filter((_, i) => Number(found[`a${i}`]) === 1);
  if (back.length > 0) {
    const was = pick({ ...after, ...pick(before, back) }, table.keys);
    set(run.db, table.name, key, pick(before, back));
    // A trigger clears the hash when the text is set, so the old hash goes in after it.
    if (back.includes('content') && 'duplicate_hash' in before) {
      set(run.db, table.name, was, pick(before, ['duplicate_hash']));
    }
    const drop = () => set(run.db, table.name, was, pick(after, back));
    run.puts.push({ table: table.name, key: was, drop });
  }
  const daily = (n: string) => table.name === 'memories' && DAILY_COLUMNS.has(n);
  return moved.every((n, i) => daily(n) || Number(found[`a${i}`] || found[`b${i}`]) === 1);
}

/** `row` cut to the columns the store still has; the rest are noted as lost. */
function known(run: Run, table: Table, row: Row): Row {
  for (const name of Object.keys(row)) {
    if (!table.columns.includes(name)) run.lost.add(`${table.name}.${name}`);
  }
  return pick(row, table.columns);
}

function takeBack(run: Run, tenantId: string, change: Change): boolean {
  let table = run.tables.get(change.table);
  if (!table) run.tables.set(change.table, (table = tableOf(run.db, change.table)));
  const row = 'made' in change ? change.made : 'gone' in change ? change.gone : change.after;
  // No table, or a key column gone: a part of a key could reach other rows.
  if (table.keys.length === 0 || !table.keys.every((n) => n in row)) return false;
  if ('tenant_id' in row && row.tenant_id !== tenantId) return false;
  const key = pick(row, table.keys);
  if ('made' in change) return takeMade(run, table, known(run, table, change.made), key);
  if ('gone' in change) return putGone(run, table, known(run, table, change.gone), key);
  const before = known(run, table, change.before);
  return putBefore(run, table, before, known(run, table, change.after), key);
}

/** True for a write the schema refused, such as a trigger's RAISE or a missing parent. */
function refused<E>(error: E): boolean {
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
  const where = matching(key);
  return [...new Set(links.map((l) => l.id))].some((id) => {
    const parts = links.filter((l) => l.id === id);
    const held = parts.map((p) => `c.${quoted(p.from)} IS NOT NULL`).join(' AND ');
    const match = parts.map((p) => `p.${quoted(p.to)} = c.${quoted(p.from)}`).join(' AND ');
    const sql =
      `SELECT 1 FROM (SELECT * FROM ${quoted(table)} WHERE ${where.sql}) AS c WHERE ${held} ` +
      `AND NOT EXISTS (SELECT 1 FROM ${quoted(parts[0].table)} AS p WHERE ${match})`;
    return db.prepare(sql).get(...where.values) !== undefined;
  });
}

/** Takes out what went in with no parent until none is left, as a deferred key would fail the
 * commit; answers the table of each row taken out. */
function dropOrphans(db: DatabaseSyncLike, puts: readonly Put[]): string[] {
  const dropped: string[] = [];
  for (let left = puts; ;) {
    // SAFETY: foreign_key_check answers one row per broken link, each naming its `table`.
    const check = db.prepare('PRAGMA foreign_key_check').all() as Array<{ table: string }>;
    const flagged = new Set(check.map((row) => row.table));
    const orphans = left.filter((put) => flagged.has(put.table) && lacksParent(db, put));
    if (orphans.length === 0) return dropped;
    for (const put of orphans) {
      put.drop();
      dropped.push(put.table);
    }
    left = left.filter((put) => !orphans.includes(put));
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
    const run: Run = { db, tables: new Map(), lost: new Set(), puts: [] };
    const out: string[] = [];
    for (const change of [...changes].reverse()) {
      try {
        const back = withWriteScope(db, 'undo_row', () => takeBack(run, tenantId, change));
        if (!back) out.push(change.table);
      } catch (error) {
        if (!refused(error)) throw error;
        out.push(change.table);
      }
    }
    out.push(...dropOrphans(db, run.puts));
    const missed: Record<string, number> = {};
    for (const table of out) missed[table] = (missed[table] ?? 0) + 1;
    const restored = changes.length - out.length;
    audit(db, 'undo', { tenantId, actor, metadata: { restored, missed } });
    return { restored, missed, lostColumns: [...run.lost] };
  });
}
