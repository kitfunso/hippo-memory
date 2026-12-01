// The one place a search term becomes an FTS5 phrase.

import type { DatabaseSyncLike } from '../../../db/index.js';
import { cachedStatement } from '../../../db/statement-cache.js';

/** `term` as one FTS5 phrase: wrapped in double quotes, each inner quote doubled. */
export function ftsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

/** A MATCH query that hits a row holding any of `terms` as a phrase. */
export function ftsAnyPhrase(terms: readonly string[]): string {
  return terms.map(ftsPhrase).join(' OR ');
}

export interface PhraseLimits {
  readonly bytes: number;
  readonly missRows: number;
}

export const PHRASE_LIMITS: PhraseLimits = { bytes: 32 * 1024 * 1024, missRows: 16_384 };
const BYTES_PER_POSTING = 16;
const BYTES_PER_PHRASE = 128;
const BYTES_PER_KEY_CHAR = 2;
const SUM_ERROR_PER_TERM = 2 * Number.EPSILON;

interface Postings {
  readonly rowids: Float64Array;
  readonly scores: Float64Array;
}

interface HandlePostings {
  stamp: string;
  bytes: number;
  readonly byPhrase: Map<string, Postings | null>;
}

export interface ScoredRowid {
  readonly rowid: number;
  readonly score: number;
}

const postingsByHandle = new WeakMap<DatabaseSyncLike, HandlePostings>();

function stampOf(db: DatabaseSyncLike): string {
  // SAFETY: pragma_data_version answers one row with no WHERE.
  const { version, changes } = cachedStatement(
    db,
    'SELECT data_version AS version, total_changes() AS changes FROM pragma_data_version',
  ).get() as { version: number; changes: number };
  return `${version}:${changes}`;
}

function keptAt(db: DatabaseSyncLike, stamp: string): HandlePostings | null {
  const known = postingsByHandle.get(db);
  if (known !== undefined && known.stamp === stamp) return known;
  postingsByHandle.set(db, { stamp, bytes: 0, byPhrase: new Map() });
  return null;
}

export function phrasesKeptOn(db: DatabaseSyncLike): boolean {
  return keptAt(db, stampOf(db)) !== null;
}

function readPostings(db: DatabaseSyncLike, phrase: string, most: number): Postings | null {
  // SAFETY: the SELECT names both keys of each row.
  const rows = cachedStatement(
    db,
    `SELECT rowid AS r, rank AS s FROM memories_fts WHERE memories_fts MATCH ? AND rank MATCH 'bm25()' LIMIT ?`,
  ).all(phrase, most + 1) as Array<{ r: number; s: number }>;
  if (rows.length > most) return null;
  const rowids = new Float64Array(rows.length);
  const scores = new Float64Array(rows.length);
  rows.forEach((row, i) => {
    rowids[i] = row.r;
    scores[i] = row.s;
  });
  return { rowids, scores };
}

function sizeOf(phrase: string, postings: Postings | null): number {
  return (
    BYTES_PER_PHRASE +
    phrase.length * BYTES_PER_KEY_CHAR +
    (postings === null ? 0 : postings.rowids.length * BYTES_PER_POSTING)
  );
}

function keep(
  kept: HandlePostings,
  phrase: string,
  postings: Postings | null,
  budget: number,
): void {
  const size = sizeOf(phrase, postings);
  if (size > budget) return;
  for (const [oldest, old] of kept.byPhrase) {
    if (kept.bytes + size <= budget) break;
    kept.byPhrase.delete(oldest);
    kept.bytes -= sizeOf(oldest, old);
  }
  kept.byPhrase.set(phrase, postings);
  kept.bytes += size;
}

function keptHit(kept: HandlePostings, phrase: string): Postings | null | undefined {
  const hit = kept.byPhrase.get(phrase);
  if (hit === undefined) return undefined;
  kept.byPhrase.delete(phrase);
  kept.byPhrase.set(phrase, hit);
  return hit;
}

function allPostings(
  db: DatabaseSyncLike,
  kept: HandlePostings,
  phrases: readonly string[],
  limits: PhraseLimits,
): Postings[] | null {
  const common = phrases.find((phrase) => kept.byPhrase.get(phrase) === null);
  if (common !== undefined) {
    keptHit(kept, common);
    return null;
  }
  let left = limits.missRows;
  const found: Postings[] = [];
  for (const phrase of phrases) {
    const hit = keptHit(kept, phrase);
    if (hit !== undefined && hit !== null) {
      found.push(hit);
      continue;
    }
    const read = readPostings(db, phrase, Math.min(left, limits.missRows));
    if (read === null) {
      if (left === limits.missRows) keep(kept, phrase, null, limits.bytes);
      return null;
    }
    left -= read.rowids.length;
    keep(kept, phrase, read, limits.bytes);
    found.push(read);
  }
  return found;
}

function summedScores(phrases: readonly Postings[]): Map<number, number> {
  const sums = new Map<number, number>();
  for (const { rowids, scores } of phrases) {
    for (let i = 0; i < rowids.length; i++) {
      const rowid = rowids[i]!;
      const before = sums.get(rowid);
      sums.set(rowid, before === undefined ? scores[i]! : before + scores[i]!);
    }
  }
  return sums;
}

function byScoreThenRowid(a: ScoredRowid, b: ScoredRowid): number {
  if (a.score !== b.score) return a.score < b.score ? -1 : 1;
  return a.rowid === b.rowid ? 0 : a.rowid < b.rowid ? -1 : 1;
}

function siftDown(heap: ScoredRowid[], from: number): void {
  let at = from;
  for (;;) {
    const left = 2 * at + 1;
    const right = left + 1;
    let worst = at;
    if (left < heap.length && byScoreThenRowid(heap[left]!, heap[worst]!) > 0) worst = left;
    if (right < heap.length && byScoreThenRowid(heap[right]!, heap[worst]!) > 0) worst = right;
    if (worst === at) return;
    [heap[at], heap[worst]] = [heap[worst]!, heap[at]!];
    at = worst;
  }
}

function siftUp(heap: ScoredRowid[], from: number): void {
  let at = from;
  while (at > 0) {
    const parent = (at - 1) >> 1;
    if (byScoreThenRowid(heap[parent]!, heap[at]!) >= 0) return;
    [heap[at], heap[parent]] = [heap[parent]!, heap[at]!];
    at = parent;
  }
}

function lowestScores(sums: Map<number, number>, count: number): ScoredRowid[] {
  const heap: ScoredRowid[] = [];
  for (const [rowid, score] of sums) {
    const row = { rowid, score };
    if (heap.length < count) {
      heap.push(row);
      siftUp(heap, heap.length - 1);
    } else if (count > 0 && byScoreThenRowid(row, heap[0]!) < 0) {
      heap[0] = row;
      siftDown(heap, 0);
    }
  }
  return heap.sort(byScoreThenRowid);
}

function termsOf(phrases: readonly Postings[], rowid: number): number[] {
  return phrases.map(({ rowids, scores }) => {
    const at = rowids.indexOf(rowid);
    return at < 0 ? 0 : scores[at]!;
  });
}

function sameTerms(phrases: readonly Postings[], a: number, b: number): boolean {
  const left = termsOf(phrases, a);
  const right = termsOf(phrases, b);
  return left.every((score, i) => Object.is(score, right[i]));
}

function sumError(score: number, terms: number): number {
  return terms * (SUM_ERROR_PER_TERM * Math.abs(score) + 2 * Number.MIN_VALUE);
}

function orderIsExact(rows: readonly ScoredRowid[], phrases: readonly Postings[]): boolean {
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1]!;
    const b = rows[i]!;
    const room = sumError(a.score, phrases.length) + sumError(b.score, phrases.length);
    if (b.score - a.score <= room && !sameTerms(phrases, a.rowid, b.rowid)) return false;
  }
  return true;
}

function exactLowest(phrases: readonly Postings[], count: number): ScoredRowid[] | null {
  const rows = lowestScores(summedScores(phrases), count + 1);
  return orderIsExact(rows, phrases) ? rows.slice(0, count) : null;
}

export function keptPhraseRows(
  db: DatabaseSyncLike,
  terms: readonly string[],
  count: number,
  limits: PhraseLimits = PHRASE_LIMITS,
): ScoredRowid[] | null {
  const kept = keptAt(db, stampOf(db));
  if (kept === null) return null;
  const phrases = allPostings(db, kept, terms.map(ftsPhrase), limits);
  return phrases === null ? null : exactLowest(phrases, count);
}
