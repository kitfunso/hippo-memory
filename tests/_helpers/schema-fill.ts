import { indexKeyOf, tableColumns } from '../../scripts/invariants/schema-rows.mjs';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import type { SqlParam } from './schema-stores.js';

export interface Column {
  readonly name: string;
  readonly type: string;
  readonly notnull: boolean;
  readonly pk: number;
  readonly literal: SqlParam | undefined;
}

export interface Link {
  readonly id: number;
  readonly from: string;
  readonly parent: string;
  readonly to: string;
  readonly onDelete: string;
  readonly onUpdate: string;
}

export interface TableLayout {
  readonly name: string;
  readonly columns: readonly Column[];
  readonly generated: ReadonlySet<string>;
  readonly links: readonly Link[];
  readonly key: readonly string[];
  readonly rowidAlias: string | undefined;
  readonly withoutRowid: boolean;
  readonly uniqueColumns: ReadonlySet<string>;
}

export type Row = ReadonlyMap<string, SqlParam>;

const PICKED = new Map<string, SqlParam>([
  ['memories.kind', 'distilled'],
  ['goal_stack.status', 'active'],
  ['memory_conflicts.status', 'open'],
  ['task_snapshots.status', 'active'],
  ['agent_asks.kind', 'text'],
  ['agent_asks.status', 'open'],
  ['agent_asks.answer', 'yes'],
  ['agent_asks.answered_by', 'keith'],
  ['entities.entity_type', 'person'],
  ['entities.source_kind', 'distilled'],
  ['relations.rel_type', 'owns'],
  ['relations.source_kind', 'distilled'],
  ['graph_extraction_queue.kind', 'distilled'],
  ['recall_trace_outcomes.outcome', 'positive'],
  ['recall_traces.pipeline', 'api'],
  ['retrieval_policy.policy_type', 'hybrid'],
]);

export const TENANT = 'default';

function literalOf(text: string | null): SqlParam | undefined {
  if (text === null) return undefined;
  if (/^'.*'$/s.test(text)) return text.slice(1, -1).replaceAll("''", "'");
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return undefined;
}

interface ColumnInfo {
  name: string;
  type: string;
  notnull: number;
  pk: number;
  dflt_value: string | null;
  hidden: number;
}

interface LinkInfo {
  id: number;
  table: string;
  from: string;
  to: string | null;
  on_delete: string;
  on_update: string;
}

function columnsOf(rows: readonly ColumnInfo[]): Column[] {
  return rows.map((row) => ({
    name: row.name,
    type: row.type.toUpperCase(),
    notnull: row.notnull === 1,
    pk: row.pk,
    literal: literalOf(row.dflt_value),
  }));
}

const QUOTED = /'((?:[^']|'')*)'/g;

export function columnsNamed(columns: readonly string[], ...exprs: readonly string[]): string[] {
  const named = new Set(exprs.flatMap((expr) => expr.replace(QUOTED, '').match(/[A-Za-z_]\w*/g) ?? []));
  return columns.filter((column) => named.has(column));
}

function uniqueColumnsOf(db: DatabaseSyncLike, table: string, columns: readonly string[]): Set<string> {
  // SAFETY: the SELECT names one TEXT column, name.
  const indexes = db.prepare(`SELECT name FROM pragma_index_list(?, 'main') WHERE "unique" = 1`).all(table) as {
    name: string;
  }[];
  // SAFETY: indexKeyOf returns each key part as a column name or the text of its expression.
  const parts = indexes.flatMap(({ name }) => (indexKeyOf(db, name) as { parts: string[] }).parts);
  return new Set(columnsNamed(columns, ...parts));
}

const layouts = new WeakMap<DatabaseSyncLike, Map<string, TableLayout>>();

export function layoutOf(db: DatabaseSyncLike, table: string): TableLayout {
  const cache = layouts.get(db) ?? new Map<string, TableLayout>();
  layouts.set(db, cache);
  const known = cache.get(table);
  if (known) return known;
  // SAFETY: tableColumns selects every field of ColumnInfo.
  const all = tableColumns(db, table) as ColumnInfo[];
  const columns = columnsOf(all.filter((column) => column.hidden === 0));
  const key = columns
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((column) => column.name);
  // SAFETY: the SELECT names one INTEGER column, wr.
  const { wr } = db.prepare("SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = ?").get(table) as {
    wr: number;
  };
  const single = key.length === 1 ? columns.find((column) => column.name === key[0]) : undefined;
  // SAFETY: the SELECT names every field of LinkInfo.
  const links = db
    .prepare(
      `SELECT id, "table", "from", "to", on_delete, on_update FROM pragma_foreign_key_list(?, 'main') ORDER BY id`,
    )
    .all(table) as LinkInfo[];
  const layout: TableLayout = {
    name: table,
    columns,
    generated: new Set(all.filter((column) => column.hidden !== 0).map((column) => column.name)),
    key,
    rowidAlias: wr === 0 && single?.type === 'INTEGER' ? single.name : undefined,
    withoutRowid: wr === 1,
    uniqueColumns: uniqueColumnsOf(
      db,
      table,
      columns.map((column) => column.name),
    ),
    links: links.map((link) => ({
      id: link.id,
      from: link.from,
      parent: link.table,
      to: link.to ?? '',
      onDelete: link.on_delete,
      onUpdate: link.on_update,
    })),
  };
  cache.set(table, layout);
  return layout;
}

export function parentColumn(db: DatabaseSyncLike, link: Link): string {
  return link.to === '' ? layoutOf(db, link.parent).key[0]! : link.to;
}

function valueOf(layout: TableLayout, column: Column, n: number): SqlParam {
  const picked = PICKED.get(`${layout.name}.${column.name}`);
  if (picked !== undefined) return picked;
  if (column.name === 'tenant_id') return TENANT;
  const keyed = layout.uniqueColumns.has(column.name) || column.pk > 0;
  if (!keyed && !column.notnull) return null;
  if (column.literal !== undefined && !keyed) return column.literal;
  if (column.type === 'INTEGER') return n;
  if (column.type === 'REAL') return n + 0.5;
  if (column.type === 'BLOB') return Uint8Array.of(n);
  return `${column.name}-${n}`;
}

export function insertSql(layout: TableLayout): string {
  const names = layout.columns.map((column) => `"${column.name}"`).join(', ');
  return `INSERT INTO main."${layout.name}" (${names}) VALUES (${layout.columns.map(() => '?').join(', ')})`;
}

interface KeyFilter {
  readonly sql: string;
  readonly values: SqlParam[];
}

export function whereKey(layout: TableLayout, row: Row): KeyFilter {
  const key = layout.rowidAlias !== undefined || layout.key.length === 0 ? [layout.rowidAlias ?? 'rowid'] : layout.key;
  return {
    sql: key.map((name) => `"${name}" IS ?`).join(' AND '),
    values: key.map((name) => row.get(name) ?? null),
  };
}

export function present(db: DatabaseSyncLike, table: string, key: Row, values: Row): boolean {
  const where = whereKey(layoutOf(db, table), key);
  const named = [...values.keys()].map((name) => ` AND "${name}" IS ?`).join('');
  // SAFETY: the SELECT names one count column, n.
  const found = db
    .prepare(`SELECT count(*) AS n FROM main."${table}" WHERE ${where.sql}${named}`)
    .get(...where.values, ...values.values()) as { n: number };
  return found.n === 1;
}

export class Seeder {
  readonly #db: DatabaseSyncLike;
  #n = 0;

  constructor(db: DatabaseSyncLike) {
    this.#db = db;
  }

  next(): number {
    this.#n += 1;
    return this.#n;
  }

  values(table: string, given: Row = new Map()): Map<string, SqlParam> {
    const layout = layoutOf(this.#db, table);
    const n = this.next();
    const row = new Map<string, SqlParam>();
    for (const column of layout.columns) {
      if (given.has(column.name)) row.set(column.name, given.get(column.name)!);
      else row.set(column.name, this.#linked(layout, column) ?? valueOf(layout, column, n));
    }
    return row;
  }

  row(table: string, given: Row = new Map()): Row {
    const row = this.values(table, given);
    const layout = layoutOf(this.#db, table);
    this.#db.prepare(insertSql(layout)).run(...layout.columns.map((column) => row.get(column.name) ?? null));
    return row;
  }

  #linked(layout: TableLayout, column: Column): SqlParam | undefined {
    const link = layout.links.find((candidate) => candidate.from === column.name);
    if (link === undefined) return undefined;
    if (link.parent === layout.name) return null;
    return this.row(link.parent).get(parentColumn(this.#db, link)) ?? null;
  }
}
