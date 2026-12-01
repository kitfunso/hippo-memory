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

export const PHRASE_POSTINGS_BYTES = 32 * 1024 * 1024;
const BYTES_PER_POSTING = 16;
const BYTES_PER_PHRASE = 128;

interface Postings {
  readonly rowids: Float64Array;
  readonly scores: Float64Array;
}

interface HandlePostings {
  stamp: string;
  bytes: number;
  readonly byPhrase: Map<string, Postings>;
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

function readPostings(db: DatabaseSyncLike, phrase: string): Postings {
  // SAFETY: the SELECT names both keys of each row.
  const rows = cachedStatement(
    db,
    `SELECT rowid AS r, rank AS s FROM memories_fts WHERE memories_fts MATCH ? AND rank MATCH 'bm25()'`,
  ).all(phrase) as Array<{ r: number; s: number }>;
  const rowids = new Float64Array(rows.length);
  const scores = new Float64Array(rows.length);
  rows.forEach((row, i) => {
    rowids[i] = row.r;
    scores[i] = row.s;
  });
  return { rowids, scores };
}

function sizeOf(postings: Postings): number {
  return BYTES_PER_PHRASE + postings.rowids.length * BYTES_PER_POSTING;
}

function keep(kept: HandlePostings, phrase: string, postings: Postings): void {
  const size = sizeOf(postings);
  if (size > PHRASE_POSTINGS_BYTES) return;
  for (const [oldest, old] of kept.byPhrase) {
    if (kept.bytes + size <= PHRASE_POSTINGS_BYTES) break;
    kept.byPhrase.delete(oldest);
    kept.bytes -= sizeOf(old);
  }
  kept.byPhrase.set(phrase, postings);
  kept.bytes += size;
}

function postingsOf(db: DatabaseSyncLike, kept: HandlePostings, phrase: string): Postings {
  const hit = kept.byPhrase.get(phrase);
  if (hit !== undefined) {
    kept.byPhrase.delete(phrase);
    kept.byPhrase.set(phrase, hit);
    return hit;
  }
  const read = readPostings(db, phrase);
  keep(kept, phrase, read);
  return read;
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

function siftDown(heap: ScoredRowid[], from: number): void {
  let at = from;
  for (;;) {
    const left = 2 * at + 1;
    const right = left + 1;
    let worst = at;
    if (left < heap.length && heap[left]!.score > heap[worst]!.score) worst = left;
    if (right < heap.length && heap[right]!.score > heap[worst]!.score) worst = right;
    if (worst === at) return;
    [heap[at], heap[worst]] = [heap[worst]!, heap[at]!];
    at = worst;
  }
}

function siftUp(heap: ScoredRowid[], from: number): void {
  let at = from;
  while (at > 0) {
    const parent = (at - 1) >> 1;
    if (heap[parent]!.score >= heap[at]!.score) return;
    [heap[at], heap[parent]] = [heap[parent]!, heap[at]!];
    at = parent;
  }
}

function lowestScores(sums: Map<number, number>, count: number): ScoredRowid[] {
  const heap: ScoredRowid[] = [];
  for (const [rowid, score] of sums) {
    if (heap.length < count) {
      heap.push({ rowid, score });
      siftUp(heap, heap.length - 1);
    } else if (count > 0 && score < heap[0]!.score) {
      heap[0] = { rowid, score };
      siftDown(heap, 0);
    }
  }
  return heap.sort((a, b) => a.score - b.score);
}

export function keptPhraseRows(
  db: DatabaseSyncLike,
  terms: readonly string[],
  count: number,
): ScoredRowid[] | null {
  const kept = keptAt(db, stampOf(db));
  if (kept === null) return null;
  const phrases = terms.map((term) => postingsOf(db, kept, ftsPhrase(term)));
  return lowestScores(summedScores(phrases), count);
}
