// loadSearchRows (src/store/sqlite/recall/search-rows.ts) answers through one of four paths: no terms, FTS5, LIKE, then
// every row. FTS5's bm25 only orders the rows; no row carries a search score.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { writeEntryDbOnly } from '../../src/store/sqlite/entries/entry-writes.js';
import { listRecallEntries } from '../../src/store/sqlite/recall/search-rows.js';
import { loadSearchEntries, writeEntry, writeEntriesTogether } from '../_helpers/root-forms.js';
import { createRequire } from 'node:module';
import { closeHippoDb, openHippoDb, setMeta, type DatabaseSyncLike } from '../../src/db/index.js';
import type { RecallSearchEntriesOptions } from '../../src/base/ports/store/sharing.js';
import { ftsAnyPhrase } from '../../src/store/sqlite/recall/fts-phrase.js';
import { LIKE_WINDOW_TERMS } from '../../src/store/rules/windows.js';
import { tokenize } from '../../src/base/util/tokenize.js';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { countMatching, peakRowsRead, recordStatements } from '../_helpers/count-statements.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';
import { removeDir } from '../_helpers/remove-dir.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

// SAFETY: node:sqlite has no bundled types; `all` takes SQL params and returns the rows.
const { StatementSync } = createRequire(import.meta.url)('node:sqlite') as {
  StatementSync: { prototype: { all(...params: unknown[]): unknown[] } };
};

function makeRaw(text: string): MemoryEntry {
  return createMemory(text, {
    layer: Layer.Buffer,
    confidence: 'observed',
    kind: 'raw',
    tenantId: 'default',
  });
}

describe('loadSearchEntries paths', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('f1');
  });
  afterEach(() => removeDir(root));

  it('FTS path: a match in a shorter row ranks first, and no row carries a score', () => {
    // Written first and sorting later by content, so only bm25 can put it first.
    writeEntry(root, makeRaw('alpha beta'));
    writeEntry(root, makeRaw('alpha ant beta gamma delta'));
    writeEntry(root, makeRaw('zeta eta theta'));
    const results = loadSearchEntries(root, 'alpha beta', 200, 'default');
    expect(results.map((e) => e.content)).toEqual(['alpha beta', 'alpha ant beta gamma delta']);
    expect(results.filter((e) => 'bm25Score' in e)).toEqual([]);
  });

  it('FTS path: a two-term match ranks before a one-term match', () => {
    writeEntry(root, makeRaw('alpha beta'));
    writeEntry(root, makeRaw('alpha alone'));
    const results = loadSearchEntries(root, 'alpha beta', 200, 'default');
    expect(results.map((e) => e.content)).toEqual(['alpha beta', 'alpha alone']);
  });

  it('No-terms path: an empty query returns every row', () => {
    writeEntry(root, makeRaw('any content'));
    const results = loadSearchEntries(root, '', 200, 'default');
    expect(results.map((e) => e.content)).toEqual(['any content']);
  });

  it('No-terms path: honours the LIMIT parameter', async () => {
    // Self-review found the no-terms path was uncapped pre-v1.7.0 (codex
    // diff-pass only flagged the bottom-of-function full-store fallback).
    // Insert 50 raws, request limit=10, assert exactly 10 returned.
    for (let i = 0; i < 50; i++) writeEntry(root, makeRaw(`row ${i}`));

    const results = loadSearchEntries(root, '', 10, 'default');
    expect(results.length).toBe(10);
  });

  it('No-terms path: returns rows ordered by created ASC then id ASC, with stamped created surviving writeEntry', async () => {
    // P1[5]: verify stamped `created` survives writeEntry → roundtrip read.
    // upsertEntryRow (store/entry-row.ts) passes entry.created straight through;
    // a future normalizer would silently break this test. Anchor explicitly.
    const probe = makeRaw('roundtrip probe');
    probe.created = '2026-05-06T00:00:00.000Z';
    // codex P1[3]: stamp valid_from too — createMemory sets it to now() at
    // construction; without alignment, valid_from > created is illegal-state
    // bait for any future schema migration. Cheap future-proofing.
    probe.validFrom = probe.created;
    writeEntry(root, probe);
    const reread = loadSearchEntries(root, '', 1, 'default');
    expect(reread.length).toBe(1);
    expect(reread[0]!.created).toBe('2026-05-06T00:00:00.000Z');

    // Now the actual ORDER BY assertion: src/store/search-rows.ts no-terms SQL is
    // `ORDER BY created ASC, id ASC LIMIT ?`. Existing test asserts row
    // count but not order. Pin chronological ordering.
    const created: string[] = [];
    for (let i = 0; i < 50; i++) {
      const e = makeRaw(`row-${i.toString().padStart(2, '0')}`);
      // Spaced 1s apart so byte-cmp ordering is unambiguous.
      e.created = new Date(Date.UTC(2026, 4, 6, 1, 0, i)).toISOString();
      created.push(e.created);
      writeEntry(root, e);
    }

    const results = loadSearchEntries(root, '', 10, 'default');
    expect(results.length).toBe(10);
    // Earliest 10 by created ASC: the 'roundtrip probe' at 00:00:00Z is first,
    // then rows 0-8 at 01:00:00Z through 01:00:08Z.
    const expectedOrder = ['2026-05-06T00:00:00.000Z', ...created.slice(0, 9)];
    const got = results.map((e) => e.created);
    expect(got).toEqual(expectedOrder);
  });

  it('LIKE fallback path: a part-word query reaches LIKE; expected row anchored', () => {
    // FTS5 matches whole tokens, so a part-word is the only route to LIKE that leaves the FTS index untouched.
    writeEntry(root, makeRaw('alphabet soup contents'));
    const results = loadSearchEntries(root, 'alphab', 200, 'default');
    expect(results).toHaveLength(1);
    // Anchor: the expected row must come back via the LIKE branch.
    expect(results.some((e) => e.content === 'alphabet soup contents')).toBe(true);
  });

  it('FTS path: a word only the lead-in holds finds its row', () => {
    const led = { ...makeRaw('Three times a week'), leadIn: 'user: How often do you run the zephyrline' };
    writeEntry(root, led);
    writeEntry(root, makeRaw('Plain row with no lead-in'));
    expect(loadSearchEntries(root, 'zephyrline', 200, 'default').map((e) => e.id)).toEqual([led.id]);
  });

  it('the environment cannot force the LIKE route: with the old variable set, a term query still comes back through FTS', () => {
    writeEntry(root, makeRaw('alphabet soup contents'));
    writeEntry(root, makeRaw('alphabetical order'));
    vi.stubEnv('HIPPO_FORCE_LIKE_PATH', '1');
    // LIKE would also match the substring in 'alphabetical'; FTS5 matches the whole token only.
    const results = loadSearchEntries(root, 'alphabet', 200, 'default');
    expect(results.map((e) => e.content)).toEqual(['alphabet soup contents']);
  });

  // Seeds 6,000 rows, in two transactions, since store size is the thing it varies.
  it('LIKE fallback path: a query matching nothing tests the same number of rows however large the store', () => {
    const db = openHippoDb(root);
    try {
      let lowered = 0;
      // SAFETY: node:sqlite's DatabaseSync has `function` at runtime; DatabaseSyncLike omits it because src registers none.
      (db as typeof db & { function(name: string, fn: (text: string) => string): void }).function('lower', (text) => {
        lowered++;
        return text.toLowerCase();
      });
      const rowsTested = [3000, 6000].map((size, step) => {
        db.exec('BEGIN');
        for (let i = step * 3000; i < size; i++) writeEntryDbOnly(db, makeRaw(`deploy note ${i}`));
        db.exec('COMMIT');
        const tested = (query: string): number => {
          lowered = 0;
          expect(listRecallEntries(db, query, { limit: 200, tenantId: 'default' })).toHaveLength(200);
          // The LIKE predicate lowers content and tags once per term for each row it tests.
          return lowered / 2;
        };
        // A 3-character term goes to the trigram index and LIKE tests no row; a 2-character one tests the window.
        expect(tested('zzzznonexistenttokenxxxxxx')).toBe(0);
        return tested('zq');
      });
      // Both stores outgrow the 2,000-row window LIKE tests (LIKE_WINDOW_ROWS in src/store/rules/windows.ts).
      expect(rowsTested[0]).toBe(2000);
      expect(rowsTested[1]).toBe(rowsTested[0]);
    } finally {
      closeHippoDb(db);
    }
  }, 30_000);

  it('substring path: a part-word finds a row older than the 2,000 newest, through the trigram index', () => {
    const db = openHippoDb(root);
    try {
      db.exec('BEGIN');
      writeEntryDbOnly(db, makeRaw('the quillwortledger entry'));
      for (let i = 0; i < 2500; i++) writeEntryDbOnly(db, makeRaw(`deploy note ${i}`));
      db.exec('COMMIT');
      const { result, statements } = recordStatements(() =>
        listRecallEntries(db, 'wortledg', { limit: 200, tenantId: 'default' }),
      );
      expect(result.map((e) => e.content)).toEqual(['the quillwortledger entry']);

      const sql = statements.find((text) => text.includes('memories_trigram MATCH'));
      expect(sql).toBeDefined();
      // SAFETY: EXPLAIN QUERY PLAN answers one row per step, its text in `detail`.
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail);
      expect(plan).toContainEqual(expect.stringMatching(/^SCAN t VIRTUAL TABLE INDEX \d+:/));
      expect(plan).toContainEqual(expect.stringMatching(/^SEARCH m USING INTEGER PRIMARY KEY \(rowid=\?\)/));
    } finally {
      closeHippoDb(db);
    }
  }, 30_000);

  it('CJK path: a Chinese query returns only the rows holding its words', () => {
    writeEntry(root, makeRaw('数据库连接池的大小必须设置为二十'));
    writeEntry(root, makeRaw('部署前必须先运行迁移脚本'));
    writeEntry(root, makeRaw('alpha beta'));
    const results = loadSearchEntries(root, '数据库连接池', 200, 'default');
    expect(results.map((e) => e.content)).toEqual(['数据库连接池的大小必须设置为二十']);
  });

  it('CJK path: a row holding a Korean word as a whole FTS5 token does not hide the row holding it with a particle', () => {
    writeEntry(root, makeRaw('크기 확인'));
    writeEntry(root, makeRaw('연결 풀 크기는 이십'));
    writeEntry(root, makeRaw('alpha beta'));
    const results = loadSearchEntries(root, '크기', 200, 'default');
    expect(results.map((e) => e.content).sort()).toEqual(['연결 풀 크기는 이십', '크기 확인']);
  });

  it('mixed query: a Chinese-only row joins the FTS rows of the English word', () => {
    writeEntry(root, makeRaw('postgres tuning notes'));
    writeEntry(root, makeRaw('连接池在部署后泄漏'));
    writeEntry(root, makeRaw('alpha beta'));
    const results = loadSearchEntries(root, 'postgres 连接池', 200, 'default');
    expect(results.map((e) => e.content).sort()).toEqual(['postgres tuning notes', '连接池在部署后泄漏'].sort());
  });

  it('a long CJK query stays under the SQL expression depth limit and still finds its rows', () => {
    const han = Array.from({ length: 1000 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
    const cjkRow = `${han.slice(0, 6)} 的说明`;
    writeEntry(root, makeRaw('postgres tuning notes'));
    writeEntry(root, makeRaw(cjkRow));
    writeEntry(root, makeRaw('alpha beta'));
    const results = loadSearchEntries(root, `postgres ${han}`, 200, 'default');
    expect(results.map((e) => e.content).sort()).toEqual([cjkRow, 'postgres tuning notes'].sort());
  });

  it('a query of 2,000 CJK bigrams binds at most LIKE_WINDOW_TERMS patterns for the window LIKE', () => {
    writeEntry(root, makeRaw('alpha beta'));
    const han = Array.from({ length: 2001 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
    const all = vi.spyOn(StatementSync.prototype, 'all');
    try {
      loadSearchEntries(root, han, 200, 'default');
      const likes = all.mock.calls
        .flat()
        .map(String)
        .filter((v) => v.startsWith('["%'));
      expect(likes).toHaveLength(1);
      expect(JSON.parse(likes[0] ?? '')).toHaveLength(LIKE_WINDOW_TERMS);
    } finally {
      all.mockRestore();
    }
  });

  // The trigram index holds content and tags, so only the window LIKE reaches a part of a lead-in word.
  it.each([
    ['FTS5 on, a 2-letter term', '1', 'zq'],
    ['FTS5 off, every term', '0', 'zqxvli'],
  ])('window LIKE path, %s: a part of a word only the lead-in holds finds its row', (_name, fts, query) => {
    const db = openHippoDb(root);
    try {
      setMeta(db, 'fts5_available', fts);
      const led = { ...makeRaw('Three times a week'), leadIn: 'user: How often do you run the zqxvline' };
      writeEntryDbOnly(db, led);
      writeEntryDbOnly(db, makeRaw('Plain row with no lead-in'));
      const found = listRecallEntries(db, query, { limit: 200, tenantId: 'default' });
      expect(found.map((e) => e.id)).toEqual([led.id]);
    } finally {
      closeHippoDb(db);
    }
  });

  // The tokenizer drops `%`, so `_` is the one LIKE wildcard a term can carry.
  it.each([
    ['FTS5 on, a 2-letter term', '1', '_z', 'a_zeta marker', 'bzeta marker'],
    ['FTS5 off, every term', '0', 'a_zeta', 'a_zeta marker', 'a-zeta marker'],
  ])('window LIKE path, %s: `_` in a term matches only itself', (_name, fts, query, hit, miss) => {
    expect(tokenize('a%z 50%')).toEqual(['50']);
    const db = openHippoDb(root);
    try {
      setMeta(db, 'fts5_available', fts);
      writeEntryDbOnly(db, makeRaw(hit));
      writeEntryDbOnly(db, makeRaw(miss));
      const found = listRecallEntries(db, query, { limit: 200, tenantId: 'default' });
      expect(found.map((e) => e.content)).toEqual([hit]);
    } finally {
      closeHippoDb(db);
    }
  });

  it('CJK substring path: a Chinese row older than the 2,000 newest is found through the trigram index', () => {
    const db = openHippoDb(root);
    try {
      db.exec('BEGIN');
      writeEntryDbOnly(db, makeRaw('数据库连接池的大小必须设置为二十'));
      for (let i = 0; i < 2500; i++) writeEntryDbOnly(db, makeRaw(`deploy note ${i}`));
      db.exec('COMMIT');
      const found = listRecallEntries(db, '数据库连接池', { limit: 200, tenantId: 'default' });
      expect(found.map((e) => e.content)).toEqual(['数据库连接池的大小必须设置为二十']);
    } finally {
      closeHippoDb(db);
    }
  }, 30_000);

  it('Full-store fallback path: terms that match nothing in FTS5 or LIKE return every row', () => {
    writeEntry(root, makeRaw('one row'));
    writeEntry(root, makeRaw('another row'));
    const results = loadSearchEntries(root, 'zzzznonexistenttokenxxxxxx qqqqqqq', 200, 'default');
    expect(results.map((e) => e.content).sort()).toEqual(['another row', 'one row']);
  });

  it('Full-store fallback path: honours LIMIT (regression: it was once uncapped)', () => {
    // Codex caught that the full-store fallback returned the entire tenant
    // store ignoring `limit`. Pre-v1.7.0 a query with no FTS hit and
    // limit=10 returned all 30 rows; the fix added LIMIT ?. This test
    // would FAIL on pre-v1.7.0 store.ts (returned 30) and PASSES on the
    // fix (returns exactly 10).
    writeEntriesTogether(
      root,
      Array.from({ length: 30 }, (_, i) => makeRaw(`content ${i}`)),
    );
    const results = loadSearchEntries(root, 'zzzznonexistenttokenxxxxxx qqqqqqq', 10, 'default');
    expect(results.length).toBe(10);
  });
});

interface SeededRow {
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

function seedRows(db: DatabaseSyncLike, rows: readonly SeededRow[]): void {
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

function admitted(tenant: string, scope: string | undefined): (row: MatchedRow) => boolean {
  const inScope = (row: MatchedRow): boolean =>
    scope === undefined
      ? row.scope === null || (row.scope !== 'unknown:legacy' && !row.scope.includes(':private:'))
      : row.scope === scope;
  return (row) => row.tenant_id === tenant && row.kind !== 'archived' && inScope(row);
}

interface FtsRecall {
  readonly ids: string[];
  readonly expected: string[];
  readonly fellBack: boolean;
  readonly triedTop: boolean;
  readonly topRowsRead: number;
}

interface Retried {
  readonly skipped: number;
  readonly run: FtsRecall;
}

function recallAgainstToday(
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
    fellBack: countMatching(statements, 'bm25(memories_fts)') > 0,
    triedTop: countMatching(statements, "rank MATCH 'bm25()'") > 0,
    topRowsRead: peakRowsRead(reads, "rank MATCH 'bm25()'"),
  };
}

const padded = (word: string, pad: number): string => `${word} ${'pad '.repeat(pad)}`.trim();
const byLength = (word: string, count: number, extra: Partial<SeededRow> = {}): SeededRow[] =>
  Array.from({ length: count }, (_, i) => ({ content: padded(word, i + 1), ...extra }));
const worseThan = (rows: readonly SeededRow[]): SeededRow[] =>
  rows.map((r) => ({ ...r, content: `${r.content} ${'tail '.repeat(150)}`.trim() }));

describe('FTS candidates read the top rows first', () => {
  let root: string;
  let db: DatabaseSyncLike;
  beforeEach(() => {
    root = makeRoot('fts-top');
    db = openHippoDb(root);
  });
  afterEach(() => {
    closeHippoDb(db);
    removeDir(root);
  });

  it('many matches with the limit hit: the top rows answer alone, in the order of a full sort', () => {
    seedRows(db, [...byLength('alpha', 120), { content: 'unrelated row' }]);
    const run = recallAgainstToday(db, ['alpha'], 5);
    expect(run.ids).toEqual(run.expected);
    expect(run.ids).toHaveLength(5);
    expect(run.fellBack).toBe(false);
    expect(run.topRowsRead).toBe(5);
  });

  it('fewer matches than the top rows hold: the top rows hold every match', () => {
    seedRows(db, [...byLength('alpha', 4), ...byLength('beta', 30)]);
    const run = recallAgainstToday(db, ['alpha'], 5);
    expect(run.ids).toEqual(run.expected);
    expect(run.ids).toHaveLength(4);
    expect(run.fellBack).toBe(false);
  });

  it('rows of equal bm25 at the boundary go to the full sort', () => {
    seedRows(
      db,
      Array.from({ length: 40 }, () => ({ content: 'alpha beta' })),
    );
    const run = recallAgainstToday(db, ['alpha'], 5);
    expect(run.ids).toEqual(run.expected);
    expect(run.ids).toHaveLength(5);
    expect(run.fellBack).toBe(true);
  });

  it('the top statement looks each ranked row up by id and builds no index', () => {
    seedRows(db, [...byLength('alpha', 60), ...byLength('beta', 60, { tenant: 'other' })]);
    const { statements } = recordStatements(() => listRecallEntries(db, 'alpha', { limit: 5, tenantId: 'default' }));
    const top = statements.find((sql) => sql.includes("rank MATCH 'bm25()'"));
    if (top === undefined) throw new Error('the top rows statement did not run');
    // SAFETY: every row of EXPLAIN QUERY PLAN carries a detail column.
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${top}`).all() as Array<{ detail: string }>).map((row) => row.detail);
    const lookups = plan
      .filter((detail) => detail.startsWith('SEARCH m '))
      .map((detail) => detail.replace(' LEFT-JOIN', ''));
    expect([...new Set(lookups)]).toEqual(['SEARCH m USING INDEX sqlite_autoindex_memories_1 (id=?)']);
    expect(plan.filter((detail) => detail.includes('AUTOMATIC'))).toEqual([]);
  });

  it('short rows ranked first and long rows past the limit: the top rows answer, and the long rows reach no sort', () => {
    const longTail = 'tail '.repeat(4000).trim();
    seedRows(db, [
      ...byLength('alpha', 5),
      ...byLength('alpha', 40).map((row) => ({ content: `${row.content} ${longTail}` })),
    ]);
    const run = recallAgainstToday(db, ['alpha'], 5);
    expect(run.ids).toEqual(run.expected);
    expect(run.ids).toHaveLength(5);
    expect(run.fellBack).toBe(false);
    expect(run.topRowsRead).toBe(5);
    const { statements } = recordStatements(() => listRecallEntries(db, 'alpha', { limit: 5, tenantId: 'default' }));
    const top = statements.find((sql) => sql.includes("rank MATCH 'bm25()'"));
    if (top === undefined) throw new Error('the top rows statement did not run');
    // SAFETY: every row of EXPLAIN QUERY PLAN carries a detail column.
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${top}`).all() as Array<{ detail: string }>).map((row) => row.detail);
    expect(plan).toContain('MATERIALIZE edge');
    const beforeContentSort = plan.slice(plan.indexOf('SCAN edge LEFT-JOIN'));
    expect(beforeContentSort[1]).toBe('SEARCH m USING INDEX sqlite_autoindex_memories_1 (id=?)');
  });

  it('a fallback costs the top statement one row, not the rows it would have kept', () => {
    seedRows(
      db,
      Array.from({ length: 40 }, () => ({ content: 'alpha beta' })),
    );
    const run = recallAgainstToday(db, ['alpha'], 5);
    expect(run.fellBack).toBe(true);
    expect(run.topRowsRead).toBe(1);
  });

  it.each([
    [2, false],
    [5, true],
  ])('a tie only past the boundary: limit %i falls back %s', (limit, fellBack) => {
    seedRows(db, [
      ...Array.from({ length: 3 }, () => ({ content: 'alpha' })),
      ...Array.from({ length: 40 }, () => ({ content: 'alpha pad pad pad pad' })),
    ]);
    const run = recallAgainstToday(db, ['alpha'], limit);
    expect(run.ids).toEqual(run.expected);
    expect(run.ids).toHaveLength(limit);
    expect(run.fellBack).toBe(fellBack);
  });

  it('most matches in another tenant: fewer than the limit pass, so the full sort answers', () => {
    seedRows(db, [...byLength('alpha', 60, { tenant: 'other' }), ...worseThan(byLength('alpha', 5))]);
    const run = recallAgainstToday(db, ['alpha'], 5);
    expect(run.ids).toEqual(run.expected);
    expect(run.ids).toHaveLength(5);
    expect(run.fellBack).toBe(true);
  });

  it('some of the top rows pass but fewer than the limit: the full sort answers', () => {
    const rows = byLength('alpha', 60).map((r, i) => ({ ...r, tenant: i < 2 || i > 40 ? 'default' : 'other' }));
    seedRows(db, rows);
    const run = recallAgainstToday(db, ['alpha'], 5);
    expect(run.ids).toEqual(run.expected);
    expect(run.ids).toHaveLength(5);
    expect(run.fellBack).toBe(true);
  });

  it('half the matches in another tenant, the limit still filled from the top rows', () => {
    const rows = byLength('alpha', 120).map((r, i) => ({ ...r, tenant: i % 2 === 0 ? 'default' : 'other' }));
    seedRows(db, rows);
    const run = recallAgainstToday(db, ['alpha'], 5);
    expect(run.ids).toEqual(run.expected);
    expect(run.ids).toHaveLength(5);
    expect(run.fellBack).toBe(false);
  });

  it('an alias scope that keeps few of the top rows goes to the full sort', () => {
    seedRows(db, [
      ...byLength('alpha', 60, { scope: 'proj:b' }),
      ...worseThan(byLength('alpha', 5, { scope: 'proj:a' })),
    ]);
    const run = recallAgainstToday(db, ['alpha'], 5, 'proj:a');
    expect(run.ids).toEqual(run.expected);
    expect(run.ids).toHaveLength(5);
    expect(run.fellBack).toBe(true);
  });

  it('the default scope denial keeps the order of the full sort', () => {
    seedRows(db, [
      ...byLength('alpha', 30, { scope: 'unknown:legacy' }),
      ...byLength('alpha', 30, { scope: 'slack:private:C1' }),
      ...worseThan(byLength('alpha', 8)),
    ]);
    const run = recallAgainstToday(db, ['alpha'], 5);
    expect(run.ids).toEqual(run.expected);
    expect(run.ids).toHaveLength(5);
    expect(run.fellBack).toBe(true);
  });

  it('archived rows ranked first are left out and the full sort fills the limit', () => {
    seedRows(db, [...byLength('alpha', 30, { archived: true }), ...worseThan(byLength('alpha', 6))]);
    const run = recallAgainstToday(db, ['alpha'], 5);
    expect(run.ids).toEqual(run.expected);
    expect(run.ids).toHaveLength(5);
    expect(run.fellBack).toBe(true);
  });

  const hiddenTopRows = (): SeededRow[] => [
    ...byLength('alpha', 60, { tenant: 'other' }),
    ...worseThan(byLength('alpha', 3)),
  ];
  const tagWeightedRows = (): SeededRow[] => [
    ...byLength('alpha', 40),
    ...Array.from({ length: 40 }, (_, i) => ({ content: padded('pad', i + 12), tags: ['alpha'] })),
  ];

  const sparseTaggedRows = (): SeededRow[] => [
    ...tagWeightedRows().map((r) => ({ ...r, tenant: 'other' })),
    ...worseThan(Array.from({ length: 10 }, (_, i) => ({ content: padded('pad', i + 1), tags: ['alpha'] }))),
  ];

  it.each([
    ['the top rows answer', tagWeightedRows, false],
    ['the full sort answers', sparseTaggedRows, true],
  ])('a stored rank mapping that weights tags leaves the order of unweighted bm25: %s', (_name, rows, fellBack) => {
    seedRows(db, rows());
    const rankedBy = (order: string): string[] =>
      (
        db
          .prepare(`SELECT id FROM memories_fts WHERE memories_fts MATCH ? ORDER BY ${order} LIMIT 5`)
          .all(ftsAnyPhrase(['alpha'])) as Array<{ id: string }>
      ).map((r) => r.id);
    const unweighted = rankedBy('bm25(memories_fts)');
    db.exec(`INSERT INTO memories_fts(memories_fts, rank) VALUES('rank', 'bm25(0.0, 1.0, 50.0)')`);
    expect(rankedBy('rank')).not.toEqual(unweighted);
    const run = recallAgainstToday(db, ['alpha'], 5);
    expect(run.ids).toEqual(run.expected);
    expect(run.ids).toHaveLength(5);
    expect(run.fellBack).toBe(fellBack);
  });

  it('a fallback for too few admitted rows sends the next queries of that key to the full sort', () => {
    seedRows(db, hiddenTopRows());
    const first = recallAgainstToday(db, ['alpha'], 5);
    expect(first.triedTop && first.fellBack).toBe(true);
    for (let i = 0; i < 5; i++) {
      const next = recallAgainstToday(db, ['alpha'], 5);
      expect(next.ids).toEqual(next.expected);
      expect(next.triedTop).toBe(false);
      expect(next.fellBack).toBe(true);
    }
    const otherKey = recallAgainstToday(db, ['alpha'], 5, undefined, 'other');
    expect(otherKey.ids).toEqual(otherKey.expected);
    expect(otherKey.triedTop).toBe(true);
  });

  it('rows of equal bm25 and updated_at keep the order of the full sort by content at the cut', () => {
    seedRows(db, [
      ...['a', 'b', 'c', 'd'].map((tail) => ({ content: `alpha ${tail}` })),
      ...worseThan(byLength('alpha', 40)),
    ]);
    db.exec(`UPDATE memories SET updated_at = '2026-01-01T00:00:00.000Z'`);
    const run = recallAgainstToday(db, ['alpha'], 2);
    expect(run.ids).toEqual(run.expected);
    expect(run.ids).toHaveLength(2);
    expect(run.fellBack).toBe(false);
  });

  it('rows of equal bm25 and different updated_at: the newest come first at the cut', () => {
    seedRows(
      db,
      ['a', 'b', 'c', 'd', 'e', 'f'].map((tail) => ({ content: `alpha ${tail}` })),
    );
    db.exec(`UPDATE memories SET updated_at = '2026-01-0' || instr('fbdeca', substr(content, -1)) || 'T00:00:00.000Z'`);
    const run = recallAgainstToday(db, ['alpha'], 5);
    expect(run.ids).toEqual(run.expected);
    expect(run.ids).toHaveLength(5);
    expect(run.fellBack).toBe(false);
  });

  it('a tied query skips only itself: an unrelated query with the same filters still takes the top rows', () => {
    seedRows(db, [...Array.from({ length: 40 }, () => ({ content: 'alpha beta' })), ...byLength('gamma', 120)]);
    const tied = recallAgainstToday(db, ['alpha'], 5);
    expect(tied.triedTop && tied.fellBack).toBe(true);
    for (let i = 0; i < 10; i++) {
      const again = recallAgainstToday(db, ['alpha'], 5);
      expect(again.ids).toEqual(again.expected);
      expect(again.triedTop).toBe(false);
      const other = recallAgainstToday(db, ['gamma'], 5);
      expect(other.ids).toEqual(other.expected);
      expect(other.triedTop).toBe(true);
      expect(other.fellBack).toBe(false);
    }
    const otherLimit = recallAgainstToday(db, ['alpha'], 3);
    expect(otherLimit.triedTop).toBe(true);
    expect(otherLimit.ids).toEqual(otherLimit.expected);
  });

  it('a back-off for too few admitted rows covers every query with the same filters', () => {
    seedRows(db, [...hiddenTopRows(), ...byLength('beta', 60, { tenant: 'other' }), ...worseThan(byLength('beta', 3))]);
    const first = recallAgainstToday(db, ['alpha'], 5);
    expect(first.triedTop && first.fellBack).toBe(true);
    const other = recallAgainstToday(db, ['beta'], 5);
    expect(other.ids).toEqual(other.expected);
    expect(other.triedTop).toBe(false);
    expect(other.fellBack).toBe(true);
  });

  it('a keyword with no match is answered by the top rows and sends no later query to the full sort', () => {
    seedRows(db, [...byLength('alpha', 120), { content: 'unrelated row' }]);
    const miss = recallAgainstToday(db, ['zzzz'], 5);
    expect(miss.triedTop).toBe(true);
    expect(miss.fellBack).toBe(false);
    expect(miss.expected).toEqual([]);
    for (let i = 0; i < 20; i++) {
      const next = recallAgainstToday(db, ['alpha'], 5);
      expect(next.ids).toEqual(next.expected);
      expect(next.ids).toHaveLength(5);
      expect(next.triedTop).toBe(true);
      expect(next.fellBack).toBe(false);
    }
  });

  it('every match in another tenant and all of them in the top rows: no rows, no full sort, no skip', () => {
    seedRows(db, [...byLength('alpha', 4, { tenant: 'other' }), ...byLength('beta', 4)]);
    for (let i = 0; i < 20; i++) {
      const run = recallAgainstToday(db, ['alpha'], 5);
      expect(run.expected).toEqual([]);
      expect(run.triedTop).toBe(true);
      expect(run.fellBack).toBe(false);
    }
  });

  it('a new handle on the same store starts without a skip', () => {
    seedRows(db, hiddenTopRows());
    recallAgainstToday(db, ['alpha'], 5);
    expect(recallAgainstToday(db, ['alpha'], 5).triedTop).toBe(false);
    closeHippoDb(db);
    db = openHippoDb(root);
    expect(recallAgainstToday(db, ['alpha'], 5).triedTop).toBe(true);
  });

  const NEVER_RETRIED = 400;
  const untilRetry = (): Retried => {
    for (let skipped = 0; skipped < NEVER_RETRIED; skipped++) {
      const run = recallAgainstToday(db, ['alpha'], 5);
      if (run.triedTop) return { skipped, run };
    }
    throw new Error(`the top rows were not tried again in ${NEVER_RETRIED} queries`);
  };

  it('the skip ends, and each retry that fails again skips longer', () => {
    seedRows(db, hiddenTopRows());
    expect(recallAgainstToday(db, ['alpha'], 5).triedTop).toBe(true);
    const first = untilRetry().skipped;
    const second = untilRetry().skipped;
    expect(first).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(first);
  });

  it('a retry that the top rows answer clears the skip', () => {
    seedRows(db, hiddenTopRows());
    recallAgainstToday(db, ['alpha'], 5);
    seedRows(db, byLength('alpha', 10));
    const { run: retry } = untilRetry();
    expect(retry.ids).toEqual(retry.expected);
    expect(retry.fellBack).toBe(false);
    const after = recallAgainstToday(db, ['alpha'], 5);
    expect(after.triedTop).toBe(true);
    expect(after.fellBack).toBe(false);
  });
});

describe('FTS candidates: random stores, terms and limits', () => {
  const VOCAB = ['alpha', 'beta', 'gamma'];
  const row = both(both(arr(pick(VOCAB), 1, 2), int(0, 1)), both(int(0, 2), int(0, 7)));
  const store = both(arr(row, 0, 60), both(arr(pick(VOCAB), 1, 2), both(int(1, 4), int(0, 2))));
  const scopeOf = (choice: number): string | undefined =>
    choice === 0 ? undefined : choice === 1 ? 'proj:a' : 'proj:b';

  it('the answer is the first rows of the full sort, whichever path ran', async () => {
    const root = makeRoot('fts-top-property');
    const paths = { top: 0, fullSort: 0 };
    await forAll(20261130, 50, store, ([rows, [terms, [limit, scopeChoice]]]) => {
      const db = openHippoDb(root);
      try {
        db.exec("UPDATE memories SET kind = 'archived'");
        db.exec('DELETE FROM memories_fts');
        db.exec('DELETE FROM memories');
        seedRows(
          db,
          rows.map(([[words, tenant], [scope, archivedRoll]]) => ({
            content: words.join(' '),
            tenant: tenant === 0 ? 'default' : 'other',
            scope: scope === 0 ? null : scopeOf(scope),
            archived: archivedRoll === 0,
          })),
        );
        const run = recallAgainstToday(db, [...new Set(terms)], limit, scopeOf(scopeChoice));
        if (run.expected.length === 0) return;
        paths[run.fellBack ? 'fullSort' : 'top']++;
        expect(run.ids).toEqual(run.expected);
      } finally {
        closeHippoDb(db);
      }
    });
    expect(paths.top).toBeGreaterThan(0);
    expect(paths.fullSort).toBeGreaterThan(0);
  });
});
