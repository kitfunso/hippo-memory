import type { DatabaseSyncLike } from '../../../db/index.js';
import type { SqlFragment } from '../../../db/sql.js';
import { cachedStatement } from '../../../db/statement-cache.js';

export const FTS_TOP_ROWS_PER_LIMIT = 3;
const VISIBLE_SAMPLE_ROWS = 32;
const FIRST_SKIP = 16;
const LONGEST_SKIP = 256;
const KEYS_PER_HANDLE = 256;

export type FtsTopOutcome = 'exact' | 'filtered' | 'tied';

export interface FtsTopCounts {
  top_count: number;
  top_worst: number | null;
  top_kept: number;
  top_last: number | null;
}

interface TopSkip {
  left: number;
  next: number;
}

interface HandleSkips {
  readonly filtered: Map<string, TopSkip>;
  readonly tied: Map<string, TopSkip>;
  readonly dense: Set<string>;
}

const skipsByHandle = new WeakMap<DatabaseSyncLike, HandleSkips>();

export function ftsTopOutcome(counts: FtsTopCounts, topRows: number, limit: number): FtsTopOutcome {
  if (counts.top_count < topRows) return 'exact';
  const { top_kept: kept, top_last: last, top_worst: worst } = counts;
  if (kept !== limit || last === null || worst === null) return 'filtered';
  return last < worst ? 'exact' : 'tied';
}

function skipped(byKey: Map<string, TopSkip>, key: string): boolean {
  const skip = byKey.get(key);
  if (skip === undefined || skip.left === 0) return false;
  skip.left -= 1;
  return true;
}

function note(byKey: Map<string, TopSkip>, key: string, unproven: boolean): void {
  const skip = byKey.get(key);
  byKey.delete(key);
  if (!unproven) return;
  const length = skip?.next ?? FIRST_SKIP;
  byKey.set(key, { left: length, next: Math.min(length * 2, LONGEST_SKIP) });
  if (byKey.size > KEYS_PER_HANDLE) byKey.delete(byKey.keys().next().value!);
}

function skipsOf(db: DatabaseSyncLike): HandleSkips {
  const known = skipsByHandle.get(db);
  if (known !== undefined) return known;
  const fresh = {
    filtered: new Map<string, TopSkip>(),
    tied: new Map<string, TopSkip>(),
    dense: new Set<string>(),
  };
  skipsByHandle.set(db, fresh);
  return fresh;
}

export function ftsTopSkipped(db: DatabaseSyncLike, filterKey: string, tieKey: string): boolean {
  const skips = skipsByHandle.get(db);
  return skips !== undefined && (skipped(skips.filtered, filterKey) || skipped(skips.tied, tieKey));
}

export function noteFtsTop(
  db: DatabaseSyncLike,
  filterKey: string,
  tieKey: string,
  outcome: FtsTopOutcome,
): void {
  const skips = skipsOf(db);
  note(skips.filtered, filterKey, outcome === 'filtered');
  note(skips.tied, tieKey, outcome === 'tied');
}

export function fewNewestMatchesVisible(
  db: DatabaseSyncLike,
  ftsQuery: string,
  admitted: SqlFragment,
): boolean {
  // SAFETY: the SELECT names both keys of the row.
  const sample = cachedStatement(
    db,
    `SELECT count(*) AS seen, count(*) FILTER (WHERE 1=1${admitted.sql}) AS visible FROM (SELECT id AS sid ` +
      `FROM memories_fts WHERE memories_fts MATCH ? ORDER BY rowid DESC LIMIT ${VISIBLE_SAMPLE_ROWS}) ` +
      `CROSS JOIN memories m ON m.id = sid`,
  ).get(...admitted.params, ftsQuery) as { seen: number; visible: number };
  return (
    sample.seen === VISIBLE_SAMPLE_ROWS && sample.visible * 2 * FTS_TOP_ROWS_PER_LIMIT < sample.seen
  );
}

export function ftsTopDense(db: DatabaseSyncLike, filterKey: string): boolean {
  return skipsByHandle.get(db)?.dense.has(filterKey) === true;
}

export function noteFtsTopDense(db: DatabaseSyncLike, filterKey: string, dense: boolean): void {
  const { dense: keys } = skipsOf(db);
  keys.delete(filterKey);
  if (!dense) return;
  keys.add(filterKey);
  if (keys.size > KEYS_PER_HANDLE) keys.delete(keys.values().next().value!);
}
