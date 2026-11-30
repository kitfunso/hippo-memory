import { cachedStatement } from './statement-cache.js';
import type { DatabaseSyncLike } from './sqlite.js';
import { errorCode, log, errorFields } from '../base/util/log.js';

export interface TableInfoHandle {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

export function tableColumns(db: TableInfoHandle, tableName: string): Set<string> {
  if (!/^[a-z_]+$/i.test(tableName)) throw new Error(`Invalid table name: ${tableName}`);
  // SAFETY: PRAGMA table_info returns one row per column, each with its name in `name`.
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
  return new Set(rows.flatMap((row) => (row.name === undefined ? [] : [row.name])));
}

export function tableHasColumn(
  db: TableInfoHandle,
  tableName: string,
  columnName: string,
): boolean {
  return tableColumns(db, tableName).has(columnName);
}

export function tableExists(db: DatabaseSyncLike, tableName: string): boolean {
  if (!/^[a-z_]+$/i.test(tableName)) throw new Error(`Invalid table name: ${tableName}`);
  const row = cachedStatement(
    db,
    `SELECT name FROM sqlite_master WHERE type='table' AND name = ?`,
  ).get(tableName) as { name?: string } | undefined;
  return !!row?.name;
}

/** Names of the real tables, without sqlite internals and FTS virtual tables. */
export function listTableNames(db: DatabaseSyncLike): string[] {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ` +
        `AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name`,
    )
    .all() as { name: string }[];
  return rows.map((r) => r.name);
}

/** Row count of one table; null when the table is missing or unreadable, which callers show as
 * unknown. */
export function countTableRows(db: DatabaseSyncLike, table: string): number | null {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM "${table.replace(/"/g, '""')}"`).get() as
      | { n: number }
      | undefined;
    return Number(row?.n ?? 0);
  } catch (err) {
    // Callers treat an uncountable table as unknown; the bundle and doctor still finish.
    log.warn(`could not count rows in table ${table}`, {
      table,
      code: errorCode(err) || 'unknown',
      ...errorFields(err),
    });
    return null;
  }
}

/**
 * Sleep runs a store keeps; stats.json lists exactly these, so a recall's stats rewrite reads a
 * fixed number of rows.
 */
export const CONSOLIDATION_RUNS_KEPT = 50;

export function pruneConsolidationRuns(db: DatabaseSyncLike, keep = CONSOLIDATION_RUNS_KEPT): void {
  db.prepare(`
    DELETE FROM consolidation_runs
    WHERE id NOT IN (
      SELECT id FROM consolidation_runs
      ORDER BY timestamp DESC, id DESC
      LIMIT ?
    )
  `).run(keep);
}
