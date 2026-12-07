import type { DatabaseSyncLike } from '../../../db/index.js';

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
  readonly narrow: Map<string, TopSkip>;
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
    narrow: new Map<string, TopSkip>(),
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

export function ftsTopNarrowSkipped(db: DatabaseSyncLike, filterKey: string): boolean {
  const skips = skipsByHandle.get(db);
  return skips !== undefined && skipped(skips.narrow, filterKey);
}

export function noteFtsTopNarrow(
  db: DatabaseSyncLike,
  filterKey: string,
  outcome: FtsTopOutcome,
): void {
  note(skipsOf(db).narrow, filterKey, outcome !== 'exact');
}
