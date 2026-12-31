// Records every row one write makes, removes or changes, through TEMP triggers on this connection.
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSyncLike, SqlValue } from '../../../db/index.js';
import type { Cell, Change, Row } from '../../../base/ports/store/undo.js';

const RECORD = 'hippo_record_change';

// Undo needs the note link and tenant even when only a record's text moved.
const ALWAYS = new Set(['tenant_id', 'memory_id', 'memory_a_id', 'duplicate_hash']);
// When one of a note's texts moved, the others say whether its old vector fits it still.
const NOTE_TEXTS = ['content', 'lead_in', 'tags_json'];

/** One column that takes a write. */
export interface LiveColumn {
  readonly name: string;
  readonly type: string;
  /** Position in the primary key from 1, or 0. */
  readonly pk: number;
}

/** `name` as a quoted SQL identifier. */
export function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** The columns of `table` that take a write; none when the store has no such table. */
export function liveColumns(db: DatabaseSyncLike, table: string): LiveColumn[] {
  // SAFETY: table_xinfo answers name, type, pk and hidden for each column.
  const rows = db.prepare(`PRAGMA table_xinfo(${quoted(table)})`).all() as Array<
    LiveColumn & { hidden: number }
  >;
  return rows.filter((column) => column.hidden === 0);
}

/** Real tables only: the search index is rebuilt from memories, and meta and the log stay. */
function recordedTables(db: DatabaseSyncLike): string[] {
  // SAFETY: table_list names each table of the schema.
  const rows = db
    .prepare(
      `SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table'
       AND name NOT LIKE 'sqlite~_%' ESCAPE '~' AND name NOT IN ('meta', 'audit_log')`,
    )
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function addTriggers(db: DatabaseSyncLike, table: string): void {
  const columns = liveColumns(db, table).map((column) => column.name);
  const call = (kind: string, side: 'OLD' | 'NEW'): string =>
    `SELECT ${RECORD}('${table}', '${kind}', ${columns.map((c) => `${side}.${quoted(c)}`).join()});`;
  const add = (event: string, body: string): void =>
    db.exec(
      `CREATE TEMP TRIGGER ${quoted(`${RECORD}_${event}_${table}`)} AFTER ${event} ` +
        `ON main.${quoted(table)} BEGIN ${body} END`,
    );
  add('INSERT', call('made', 'NEW'));
  add('DELETE', call('gone', 'OLD'));
  add('UPDATE', call('before', 'OLD') + call('after', 'NEW'));
}

const same = (a: Cell | undefined, b: Cell | undefined): boolean =>
  a === b || (a instanceof Uint8Array && b instanceof Uint8Array && isDeepStrictEqual(a, b));

/** A change without the columns that did not move: a delete can take one id off each note of a store,
 * and whole rows would make its undo file as large as the store. */
function moved(table: string, keys: ReadonlySet<string>, before: Row, after: Row): Change {
  const names = Object.keys(after).filter((n) => !same(before[n], after[n]));
  const texts = table === 'memories' && NOTE_TEXTS.some((n) => names.includes(n));
  const kept = new Set([...names, ...(texts ? [...NOTE_TEXTS, 'source'] : [])]);
  // An undo tests restored text against the marks in its own scope and project.
  if (texts || table !== 'memories') {
    kept.add('scope');
    kept.add('origin_project');
  }
  const cut = (row: Row): Row =>
    Object.fromEntries(
      Object.entries(row).filter(([n]) => keys.has(n) || kept.has(n) || ALWAYS.has(n)),
    );
  return { table, before: cut(before), after: cut(after) };
}

export interface Recording {
  /** Filled as the connection writes, in the order of the writes. */
  readonly changes: readonly Change[];
  /** Drops the triggers; call it also after an error. */
  stop(): void;
}

/** Starts to record every change this connection makes, until `stop`. */
export function recordChanges(db: DatabaseSyncLike): Recording {
  const changes: Change[] = [];
  const tables = recordedTables(db);
  const live = new Map(tables.map((t) => [t, liveColumns(db, t)]));
  const names = new Map([...live].map(([t, columns]) => [t, columns.map((c) => c.name)]));
  const keys = new Map(
    [...live].map(([t, columns]) => [
      t,
      new Set(columns.filter((c) => c.pk > 0).map((c) => c.name)),
    ]),
  );
  let before: Row = {};
  let previous: string | undefined;
  const record = (table: SqlValue, kind: SqlValue, ...values: SqlValue[]): null => {
    const name = String(table);
    const row: Row = Object.fromEntries((names.get(name) ?? []).map((c, i) => [c, values[i]]));
    if (kind === 'before') before = row;
    else if (kind === 'after') changes.push(moved(name, keys.get(name)!, before, row));
    else {
      // A live merge goes immediately before its successor is written.
      const merge = name === 'memories' && row.source === 'consolidation';
      const pair = merge && previous ? { replaces: previous } : {};
      if (kind === 'made') changes.push({ table: name, made: row, ...pair });
      else changes.push({ table: name, gone: row });
      if (name === 'memories') previous = merge && kind === 'gone' ? String(row.id) : undefined;
    }
    return null;
  };
  // Integers arrive as bigint, so one over 2^53 keeps every digit and stays apart from a real.
  db.function(RECORD, { varargs: true, useBigIntArguments: true }, record);
  const stop = (): void => {
    for (const table of tables) {
      for (const event of ['INSERT', 'DELETE', 'UPDATE']) {
        db.exec(`DROP TRIGGER IF EXISTS temp.${quoted(`${RECORD}_${event}_${table}`)}`);
      }
    }
    db.exec('PRAGMA recursive_triggers = OFF');
    // node:sqlite cannot remove a function; this lets go of the recorded rows.
    db.function(RECORD, { varargs: true }, () => null);
  };
  try {
    // A row that INSERT OR REPLACE drops fires its delete trigger only with this on.
    db.exec('PRAGMA recursive_triggers = ON');
    for (const table of tables) addTriggers(db, table);
  } catch (error) {
    stop();
    throw error;
  }
  return { changes, stop };
}
