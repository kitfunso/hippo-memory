// The one place a search term becomes an FTS5 phrase.

import type { DatabaseSyncLike } from '../../../db/index.js';
import { withMemoryDb } from '../../../db/connect.js';
import { cachedStatement } from '../../../db/statement-cache.js';

/** `term` as one FTS5 phrase: wrapped in double quotes, each inner quote doubled. */
export function ftsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

/** A MATCH query that hits a row holding any of `terms` as a phrase. */
export function ftsAnyPhrase(terms: readonly string[]): string {
  return terms.map(ftsPhrase).join(' OR ');
}

/** The tokens that memories_fts makes of each text. Its own tokenizer answers, in a table in memory,
 * as its rules for accents differ from one alphabet to the next. */
export function wordIndexTokens(texts: readonly string[]): string[][] {
  return withMemoryDb((db) => {
    db.exec('CREATE VIRTUAL TABLE asked USING fts5(text)');
    db.exec(`CREATE VIRTUAL TABLE asked_tokens USING fts5vocab(asked, 'instance')`);
    const ask = 'INSERT INTO asked(rowid, text) SELECT key, value FROM json_each(?)';
    db.prepare(ask).run(JSON.stringify(texts));
    const made = db.prepare('SELECT doc, term FROM asked_tokens ORDER BY doc, offset').all();
    const tokens: string[][] = texts.map(() => []);
    // SAFETY: the SELECT names both columns; `doc` is the rowid, the text's place in the list.
    for (const { doc, term } of made as Array<{ doc: number; term: string }>) {
      tokens[doc].push(term);
    }
    return tokens;
  });
}

export interface PhraseLimits {
  readonly bytes: number;
  readonly work: number;
}

export const PHRASE_LIMITS: PhraseLimits = { bytes: 32 * 1024 * 1024, work: 16_384 };
const BYTES_PER_POSTING = 16;
const BYTES_PER_PHRASE = 128;
const BYTES_PER_KEY_CHAR = 2;
const SUM_ERROR_PER_TERM = 2 * Number.EPSILON;
const MAX_CERTIFIED_TOKENS = 100_000;

interface Postings {
  readonly rowids: Float64Array;
  readonly scores: Float64Array;
}

interface Known {
  readonly rows: number;
  readonly postings: Postings | null;
}

interface HandlePostings {
  stamp: string;
  bytes: number;
  readonly byPhrase: Map<string, Known>;
}

interface ScoredRowid {
  readonly rowid: number;
  readonly score: number;
}

export interface RankedRowid {
  readonly rowid: number;
  readonly rank: number;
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

function sizeOf(phrase: string, known: Known): number {
  return (
    BYTES_PER_PHRASE +
    phrase.length * BYTES_PER_KEY_CHAR +
    (known.postings === null ? 0 : known.rows * BYTES_PER_POSTING)
  );
}

function keep(kept: HandlePostings, phrase: string, entry: Known, budget: number): void {
  const known = kept.byPhrase.get(phrase);
  if (known !== undefined) {
    kept.byPhrase.delete(phrase);
    kept.bytes -= sizeOf(phrase, known);
  }
  const size = sizeOf(phrase, entry);
  if (size > budget) return;
  for (const [oldest, old] of kept.byPhrase) {
    if (kept.bytes + size <= budget) break;
    kept.byPhrase.delete(oldest);
    kept.bytes -= sizeOf(oldest, old);
  }
  kept.byPhrase.set(phrase, entry);
  kept.bytes += size;
}

function keptHit(kept: HandlePostings, phrase: string): Known | undefined {
  const hit = kept.byPhrase.get(phrase);
  if (hit === undefined) return undefined;
  kept.byPhrase.delete(phrase);
  kept.byPhrase.set(phrase, hit);
  return hit;
}

interface Work {
  left: number;
  readonly asked: number;
}

function spend(work: Work, units: number): boolean {
  if (units > work.left) return false;
  work.left -= units;
  return true;
}

function rowsOf(known: Known | undefined): number {
  return known?.rows ?? 0;
}

function allPostings(
  db: DatabaseSyncLike,
  kept: HandlePostings,
  phrases: readonly string[],
  limits: PhraseLimits,
  work: Work,
): Postings[] | null {
  const known = phrases.map((phrase) => keptHit(kept, phrase));
  let least = 0;
  let longest = 0;
  for (const k of known) {
    least += rowsOf(k);
    longest = Math.max(longest, rowsOf(k));
  }
  if (least + Math.min(work.asked, longest) > work.left) return null;
  let reserved = least;
  const found: Postings[] = [];
  for (const [i, phrase] of phrases.entries()) {
    const hit = known[i];
    reserved -= rowsOf(hit);
    if (hit?.postings) {
      spend(work, hit.rows);
      found.push(hit.postings);
      continue;
    }
    const most = work.left - reserved - Math.min(work.asked, longest);
    const read = readPostings(db, phrase, most);
    if (read === null) {
      keep(kept, phrase, { rows: Math.max(rowsOf(hit), most + 1), postings: null }, limits.bytes);
      return null;
    }
    spend(work, read.rowids.length);
    keep(kept, phrase, { rows: read.rowids.length, postings: read }, limits.bytes);
    longest = Math.max(longest, read.rowids.length);
    if (reserved + Math.min(work.asked, longest) > work.left) return null;
    found.push(read);
  }
  return found;
}

interface Tally {
  readonly rowids: number[];
  readonly sums: number[];
  readonly counts: number[];
  readonly heads: number[];
  readonly entryPhrase: number[];
  readonly entryScore: number[];
  readonly entryNext: number[];
  most: number;
}

interface Ranked extends ScoredRowid {
  readonly slot: number;
}

function tally(phrases: readonly Postings[]): Tally {
  const slots = new Map<number, number>();
  const t: Tally = {
    rowids: [],
    sums: [],
    counts: [],
    heads: [],
    entryPhrase: [],
    entryScore: [],
    entryNext: [],
    most: 0,
  };
  phrases.forEach(({ rowids: ids, scores }, phrase) => {
    for (let i = 0; i < ids.length; i++) {
      const rowid = ids[i]!;
      const score = scores[i]!;
      let slot = slots.get(rowid);
      if (slot === undefined) {
        slot = t.rowids.length;
        slots.set(rowid, slot);
        t.rowids.push(rowid);
        t.sums.push(score);
        t.counts.push(1);
        t.heads.push(-1);
      } else {
        t.sums[slot] = t.sums[slot]! + score;
        t.counts[slot] = t.counts[slot]! + 1;
      }
      t.entryPhrase.push(phrase);
      t.entryScore.push(score);
      t.entryNext.push(t.heads[slot]!);
      t.heads[slot] = t.entryPhrase.length - 1;
      t.most = Math.max(t.most, t.counts[slot]!);
    }
  });
  return t;
}

function byScoreThenRowid(a: ScoredRowid, b: ScoredRowid): number {
  if (a.score !== b.score) return a.score < b.score ? -1 : 1;
  return a.rowid === b.rowid ? 0 : a.rowid < b.rowid ? -1 : 1;
}

function siftDown(heap: Ranked[], from: number): void {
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

function siftUp(heap: Ranked[], from: number): void {
  let at = from;
  while (at > 0) {
    const parent = (at - 1) >> 1;
    if (byScoreThenRowid(heap[parent]!, heap[at]!) >= 0) return;
    [heap[at], heap[parent]] = [heap[parent]!, heap[at]!];
    at = parent;
  }
}

function sumError(score: number, terms: number): number {
  return terms * (SUM_ERROR_PER_TERM * Math.abs(score) + 2 * Number.MIN_VALUE);
}

function cutoffOf(t: Tally, count: number): number {
  const heap: Ranked[] = [];
  for (let slot = 0; slot < t.sums.length; slot++) {
    const row = { rowid: t.rowids[slot]!, score: t.sums[slot]!, slot };
    if (heap.length < count) {
      heap.push(row);
      siftUp(heap, heap.length - 1);
    } else if (byScoreThenRowid(row, heap[0]!) < 0) {
      heap[0] = row;
      siftDown(heap, 0);
    }
  }
  return heap.length < count ? Infinity : heap[0]!.score;
}

function lowestScores(t: Tally, count: number, work: Work): Ranked[] | null {
  const cutoff = cutoffOf(t, count);
  const reach = cutoff + 2 * sumError(cutoff, t.most);
  let near = 0;
  for (const score of t.sums) if (score <= reach) near++;
  if (!spend(work, near)) return null;
  const rows: Ranked[] = [];
  for (let slot = 0; slot < t.sums.length; slot++) {
    const score = t.sums[slot]!;
    if (score <= reach) rows.push({ rowid: t.rowids[slot]!, score, slot });
  }
  return rows.sort(byScoreThenRowid);
}

function sameParts(t: Tally, a: Ranked, b: Ranked): boolean {
  if (t.counts[a.slot] !== t.counts[b.slot]) return false;
  let x = t.heads[a.slot]!;
  let y = t.heads[b.slot]!;
  while (x >= 0) {
    if (t.entryPhrase[x] !== t.entryPhrase[y] || !Object.is(t.entryScore[x], t.entryScore[y])) {
      return false;
    }
    x = t.entryNext[x]!;
    y = t.entryNext[y]!;
  }
  return true;
}

function closePairs(t: Tally, rows: readonly Ranked[]): Array<[Ranked, Ranked]> | null {
  const pairs: Array<[Ranked, Ranked]> = [];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1]!;
    const b = rows[i]!;
    const room = sumError(a.score, t.counts[a.slot]!) + sumError(b.score, t.counts[b.slot]!);
    if (b.score - a.score > room) continue;
    if (!sameParts(t, a, b)) return null;
    pairs.push([a, b]);
  }
  return pairs;
}

function totalTokens(size: Uint8Array): number {
  let total = 0;
  let value = 0;
  for (const byte of size) {
    value = value * 128 + (byte & 0x7f);
    if (byte < 0x80) {
      total += value;
      value = 0;
    }
  }
  return value === 0 ? total : Infinity;
}

function hasDocSizes(db: DatabaseSyncLike): boolean {
  return (
    cachedStatement(
      db,
      "SELECT 1 AS one FROM sqlite_schema WHERE type = 'table' AND name = 'memories_fts_docsize'",
    ).get() !== undefined
  );
}

function docSizes(db: DatabaseSyncLike, rowids: readonly number[]): Map<number, Uint8Array> {
  // SAFETY: the SELECT names both keys of each row; sz is the FTS5 docsize blob.
  const rows = cachedStatement(
    db,
    'SELECT d.id AS id, d.sz AS sz FROM json_each(?) j JOIN memories_fts_docsize d ON d.id = j.value',
  ).all(JSON.stringify(rowids)) as Array<{ id: number; sz: Uint8Array }>;
  return new Map(rows.map((row) => [row.id, row.sz]));
}

function sameInputs(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  const tokens = totalTokens(a);
  return tokens === totalTokens(b) && tokens < MAX_CERTIFIED_TOKENS;
}

function orderIsExact(
  db: DatabaseSyncLike,
  t: Tally,
  rows: readonly Ranked[],
  work: Work,
): boolean {
  const pairs = closePairs(t, rows);
  if (pairs === null) return false;
  if (pairs.length === 0) return true;
  const rowids = [...new Set(pairs.flatMap(([a, b]) => [a.rowid, b.rowid]))];
  if (!spend(work, rowids.length) || !hasDocSizes(db)) return false;
  const sizes = docSizes(db, rowids);
  return pairs.every(([a, b]) => sameInputs(sizes.get(a.rowid), sizes.get(b.rowid)));
}

function exactLowest(
  db: DatabaseSyncLike,
  phrases: readonly Postings[],
  count: number,
  work: Work,
): RankedRowid[] | null {
  const t = tally(phrases);
  const rows = lowestScores(t, count, work);
  if (rows === null || !orderIsExact(db, t, rows, work)) return null;
  let rank = 0;
  return rows.slice(0, count).map((row, i) => {
    if (i > 0 && row.score !== rows[i - 1]!.score) rank += 1;
    return { rowid: row.rowid, rank };
  });
}

export function keptPhraseRows(
  db: DatabaseSyncLike,
  terms: readonly string[],
  count: number,
  limits: PhraseLimits = PHRASE_LIMITS,
  budget: { left: number } = { left: limits.work },
): RankedRowid[] | null {
  if (count <= 0) return [];
  const kept = keptAt(db, stampOf(db));
  if (kept === null) return null;
  const work: Work = { left: budget.left, asked: count };
  const phrases = allPostings(db, kept, terms.map(ftsPhrase), limits, work);
  const rows = phrases === null ? null : exactLowest(db, phrases, count, work);
  budget.left = work.left;
  return rows;
}
