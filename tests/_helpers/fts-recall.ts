import type { RecallSearchEntriesOptions } from '../../src/base/ports/store/sharing.js';
import { Layer } from '../../src/base/memory/entry.js';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { writeEntryDbOnly } from '../../src/store/sqlite/entries/entry-writes.js';
import { ftsAnyPhrase } from '../../src/store/sqlite/recall/fts-phrase.js';
import { listRecallEntries } from '../../src/store/sqlite/recall/search-rows.js';
import { countMatching, peakRowsRead, recordStatements } from './count-statements.js';
import { createMemory } from './default-half-life-memory.js';

export const TOP_ROWS_SQL = 'AS top_ord';

export interface SeededRow {
  readonly content: string;
  readonly tenant?: string;
  readonly scope?: string | null;
  readonly tags?: readonly string[];
  readonly archived?: boolean;
}

interface MatchedRow {
  id: string;
  tenant_id: string;
  scope: string | null;
  kind: string;
}

export function seedRows(db: DatabaseSyncLike, rows: readonly SeededRow[]): void {
  db.exec('BEGIN');
  for (const row of rows) {
    const entry = createMemory(row.content, {
      layer: Layer.Buffer,
      confidence: 'observed',
      kind: 'raw',
      tenantId: row.tenant ?? 'default',
      scope: row.scope ?? null,
      tags: [...(row.tags ?? [])],
    });
    writeEntryDbOnly(db, entry);
    if (row.archived) db.prepare(`UPDATE memories SET kind = 'archived' WHERE id = ?`).run(entry.id);
  }
  db.exec('COMMIT');
}

function matchesInTodaysOrder(db: DatabaseSyncLike, terms: readonly string[]): MatchedRow[] {
  // SAFETY: the SELECT names every key of MatchedRow.
  return db
    .prepare(
      `SELECT m.id AS id, m.tenant_id AS tenant_id, m.scope AS scope, m.kind AS kind
       FROM memories m JOIN memories_fts f ON f.id = m.id WHERE memories_fts MATCH ?
       ORDER BY bm25(memories_fts), m.updated_at DESC, m.content ASC, m.id ASC`,
    )
    .all(ftsAnyPhrase(terms)) as MatchedRow[];
}

export function oldestAdmitted(db: DatabaseSyncLike, limit: number, scope: string | undefined): string[] {
  // SAFETY: the SELECT names every key of MatchedRow.
  const rows = db
    .prepare('SELECT id, tenant_id, scope, kind FROM memories ORDER BY created ASC, id ASC')
    .all() as MatchedRow[];
  return rows
    .filter(admitted('default', scope))
    .slice(0, limit)
    .map((row) => row.id);
}

export interface PlanRow {
  id: number;
  parent: number;
  detail: string;
}

export function queryPlan(db: DatabaseSyncLike, sql: string): PlanRow[] {
  // SAFETY: EXPLAIN QUERY PLAN answers id, parent, notused and detail for each step.
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as PlanRow[];
}

function admitted(tenant: string, scope: string | undefined): (row: MatchedRow) => boolean {
  const inScope = (row: MatchedRow): boolean =>
    scope === undefined
      ? row.scope === null || (row.scope !== 'unknown:legacy' && !row.scope.includes(':private:'))
      : row.scope === scope;
  return (row) => row.tenant_id === tenant && row.kind !== 'archived' && inScope(row);
}

export interface FtsRecall {
  readonly ids: string[];
  readonly expected: string[];
  readonly fellBack: boolean;
  readonly triedTop: boolean;
  readonly topRuns: number;
  readonly topRowsRead: number;
}

export interface Retried {
  readonly skipped: number;
  readonly run: FtsRecall;
}

export function recallAgainstToday(
  db: DatabaseSyncLike,
  terms: readonly string[],
  limit: number,
  scope?: string,
  tenant = 'default',
): FtsRecall {
  const options: RecallSearchEntriesOptions = { limit, tenantId: tenant, requestedScope: scope };
  const { result, statements, reads } = recordStatements(() => listRecallEntries(db, terms.join(' '), options));
  const expected = matchesInTodaysOrder(db, terms)
    .filter(admitted(tenant, scope))
    .slice(0, limit)
    .map((row) => row.id);
  return {
    ids: result.map((e) => e.id),
    expected,
    fellBack: countMatching(statements, 'ORDER BY bm25(memories_fts), m.updated_at') > 0,
    triedTop: countMatching(statements, TOP_ROWS_SQL) > 0,
    topRuns: countMatching(statements, TOP_ROWS_SQL),
    topRowsRead: peakRowsRead(reads, TOP_ROWS_SQL),
  };
}

export const padded = (word: string, pad: number): string => `${word} ${'pad '.repeat(pad)}`.trim();
export const byLength = (word: string, count: number, extra: Partial<SeededRow> = {}): SeededRow[] =>
  Array.from({ length: count }, (_, i) => ({ content: padded(word, i + 1), ...extra }));
export const worseThan = (rows: readonly SeededRow[]): SeededRow[] =>
  rows.map((r) => ({ ...r, content: `${r.content} ${'tail '.repeat(150)}`.trim() }));
