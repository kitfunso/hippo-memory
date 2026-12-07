#!/usr/bin/env node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const TOP_ROWS_PER_LIMIT = 3;
const NARROW_TOP_ROWS_PER_LIMIT = 1.5;
const RUNS = 7;
const WARM_QUERIES = 1000;
const SYNTHETIC_ROWS = 40_000;
const SYNTHETIC_QUERIES = 40;
const SYNTHETIC_LIMIT = 100;
const LONG_NOTES = 230;
const LONG_NOTE_WORDS = 14_000;
const SHORT_WINNERS = 100;
const LONG_LOSERS = 400;
const ADDED_TENANTS = ['long', 'mixed', 'shortlong'];
const FIXED_CLOCK = '2026-01-01 00:00:00';
const TIED_ROWS = 600;
const UNRELATED_WORDS = 40;
const UNRELATED_ROWS_PER_WORD = 100;
const SYNTHETIC_PREDICATES = ` AND m.tenant_id = ? AND m.kind != 'archived' AND (m.scope IS NULL OR (m.scope NOT IN (?) AND m.scope NOT LIKE '%:private:%')) AND m.superseded_by IS NULL`;
const SYNTHETIC_TAIL = ', m.updated_at DESC, m.content ASC, m.id ASC';
const TODAY_QUERY =
  /^SELECT (?<columns>.+?) FROM memories m JOIN memories_fts f ON f\.id = m\.id WHERE memories_fts MATCH \?(?<predicates>.*?) ORDER BY bm25\(memories_fts\)(?<tail>.*?) LIMIT \?$/;
const EARLIER_TOP_QUERY =
  /^WITH top AS \(SELECT id AS tid, rank AS r FROM memories_fts WHERE memories_fts MATCH \?(?: AND rank MATCH 'bm25\(\)')? ORDER BY rank LIMIT \?\), n AS \(SELECT count\(\*\) AS cnt, max\(r\) AS rk FROM top\) SELECT (?<columns>.+?), top\.r AS top_rank, n\.cnt AS top_count, n\.rk AS top_worst FROM top JOIN n JOIN memories m ON m\.id = top\.tid WHERE 1=1(?<predicates>.*?) ORDER BY top\.r(?<tail>.*?) LIMIT \?$/;
const PICKED_QUERY =
  /^WITH top AS \(SELECT id AS tid, rank AS r FROM memories_fts WHERE memories_fts MATCH \? AND rank MATCH 'bm25\(\)' ORDER BY rank LIMIT \?\), n AS \(SELECT count\(\*\) AS cnt, max\(r\) AS rk FROM top\), picked AS MATERIALIZED \(SELECT (?<columns>.+?), m\.updated_at AS pick_updated, top\.r AS pick_rank FROM top CROSS JOIN memories m ON m\.id = top\.tid WHERE 1=1(?<predicates>.*?) ORDER BY top\.r(?<tail>.*?) LIMIT \?\), kept AS \(.*?\) SELECT picked\.\*, n\.cnt AS top_count, .*$/;
const WINDOW_QUERY =
  /^WITH top AS \(SELECT id AS tid, rank AS r FROM memories_fts WHERE memories_fts MATCH \? AND rank MATCH 'bm25\(\)' ORDER BY rank LIMIT \?\), n AS \(SELECT count\(\*\) AS cnt, max\(r\) AS rk FROM top\), picked AS MATERIALIZED \(SELECT pick_id, pick_rank, pick_ord FROM \(SELECT top\.tid AS pick_id, top\.r AS pick_rank, row_number\(\) OVER \(ORDER BY top\.r(?<tail>.*?)\) AS pick_ord FROM top CROSS JOIN memories m ON m\.id = top\.tid WHERE 1=1(?<predicates>.*?)\) WHERE pick_ord <= \?\), kept AS \(.*?\) SELECT (?<columns>.+?), picked\.pick_ord AS top_ord, n\.cnt AS top_count, .*$/;
const TOP_QUERY =
  /^WITH top AS (?:\(SELECT id AS tid, rank AS r FROM memories_fts WHERE memories_fts MATCH \? AND rank MATCH 'bm25\(\)' ORDER BY rank LIMIT \?\)|MATERIALIZED \(SELECT f\.id AS tid, s\.r AS r FROM \(SELECT rowid AS rid, bm25\(memories_fts\) AS r FROM memories_fts WHERE memories_fts MATCH \? ORDER BY r LIMIT \?\) s CROSS JOIN memories_fts f ON f\.rowid = s\.rid\)), n AS \(SELECT count\(\*\) AS cnt, max\(r\) AS rk FROM top\), ranked AS MATERIALIZED \(SELECT top\.tid AS ranked_id, top\.r AS ranked_rank, m\.updated_at AS ranked_updated FROM top CROSS JOIN memories m ON m\.id = top\.tid WHERE 1=1(?<predicates>.*?)\), edge AS \(.*?\), picked AS MATERIALIZED \(SELECT pick_id, pick_rank, pick_ord FROM \(SELECT ranked_id AS pick_id, ranked_rank AS pick_rank, row_number\(\) OVER \(ORDER BY ranked_rank(?<tail>.*?)\) AS pick_ord FROM ranked .*?\) WHERE pick_ord <= \?\), kept AS \(.*?\) SELECT (?<columns>.+?), picked\.pick_ord AS top_ord, n\.cnt AS top_count, .*$/;
const withoutProofParams = (params) => [params[0], ...params.slice(2, -2)];
const TOP_QUERIES = [
  { pattern: TOP_QUERY, plain: (params) => [params[0], ...params.slice(2, -4), params.at(-1)] },
  { pattern: WINDOW_QUERY, plain: withoutProofParams },
  { pattern: PICKED_QUERY, plain: withoutProofParams },
];
const RANKED_UPDATED = 'ranked_updated';
const TODAY_UPDATED = 'm.updated_at';
const ROUTES = ['today', 'top_rows', 'adaptive'];

const USAGE = `usage: node benchmarks/speed/fts-replay.mjs [--synthetic] [(--source <hippo.db> | --store <copy.db>) <capture.jsonl>...]
  --source     copies the store read-only (VACUUM INTO) into a temp folder, replays on the copy, then deletes it
  --store      replays on a store copy you made yourself
  --synthetic  seeds a temp store of ${SYNTHETIC_ROWS} generated rows (no private text), needs \`npm run build\`, and replays three tenants
               (20 rows, 5% and 95% of the store), then four more on rows added after them: ${LONG_NOTES} notes of about 70 KB,
               a mixed tenant that alternates a query with tied ranks and unrelated queries, a tenant of new tied queries,
               and a tenant of ${SHORT_WINNERS} short notes ranked first with ${LONG_LOSERS} long notes ranked after them
A capture line is {sql, params, recall?}: the FTS candidate query a recall ran, in the shape of master or of the top-rows query.
A top-rows query and a query in today's shape merge into one recall only when both lines carry the same \`recall\` id.
Without one, every line counts as its own recall.
Prints one JSON line per case with the median, mean and p90 milliseconds of three routes:
  today      the query that joins every match and sorts them all
  top_rows   ranks the FTS rows alone, joins the best ${TOP_ROWS_PER_LIMIT} x limit, and runs today's query when that cannot prove the answer
  adaptive   the shipped route, its skips read from dist: top_rows on the best ${NARROW_TOP_ROWS_PER_LIMIT} x limit first, then on
             ${TOP_ROWS_PER_LIMIT} x limit, each skipped for a while after its filter kept too few rows or it could not prove the answer
Each case also prints adaptive_warm, the mean over ${WARM_QUERIES} queries on one handle, which spreads the cost of the first failed try.
In the case of new tied queries each warm query gets a key of its own, so no skip answers it.
Needs \`npm run build\`.`;

function median(values) {
  return [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];
}

function p90(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(0.9 * (values.length - 1))];
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

async function withTempDir(prefix, work) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function snapshot(source, copy) {
  const origin = new DatabaseSync(source, { readOnly: true });
  try {
    origin.prepare('VACUUM INTO ?').run(copy);
  } finally {
    origin.close();
  }
}

function timedPair(db, queries) {
  const runs = queries.map(({ sql, params }) => ({
    statement: db.prepare(sql),
    params,
    samples: [],
    rows: [],
  }));
  for (const run of runs) run.statement.all(...run.params);
  for (let i = 0; i < RUNS; i++) {
    for (const run of i % 2 === 0 ? runs : [...runs].reverse()) {
      const start = performance.now();
      run.rows = run.statement.all(...run.params);
      run.samples.push(performance.now() - start);
    }
  }
  return runs.map((run) => ({ ms: median(run.samples), rows: run.rows }));
}

function parsedQuery(form, parts, params, recall) {
  const { columns, predicates } = parts.groups;
  const tail = parts.groups.tail.replace(RANKED_UPDATED, TODAY_UPDATED);
  if (predicates.includes('f.')) return null;
  const [match, ...rest] = params;
  const limit = rest.pop();
  return { form, recall, columns, predicates, tail, match, rest, limit };
}

function parseCapture({ sql, params, recall }) {
  const text = sql.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim();
  const today = TODAY_QUERY.exec(text);
  if (today) return parsedQuery('today', today, params, recall);
  const earlier = EARLIER_TOP_QUERY.exec(text);
  if (earlier) return parsedQuery('top', earlier, [params[0], ...params.slice(2)], recall);
  for (const { pattern, plain } of TOP_QUERIES) {
    const top = pattern.exec(text);
    if (top) return parsedQuery('top', top, plain(params), recall);
  }
  return null;
}

function isFallbackOf(top, query) {
  return (
    top !== null &&
    top.form === 'top' &&
    query.form === 'today' &&
    top.recall !== undefined &&
    top.recall === query.recall
  );
}

function oneQueryPerRecall(captured) {
  const recalls = [];
  let previous = null;
  for (const query of captured) {
    const fallback = isFallbackOf(previous, query);
    previous = fallback ? null : query;
    if (!fallback) recalls.push(query);
  }
  return recalls;
}

function todaySql({ columns, predicates, tail }) {
  return (
    `SELECT ${columns} FROM memories m JOIN memories_fts f ON f.id = m.id ` +
    `WHERE memories_fts MATCH ?${predicates} ORDER BY bm25(memories_fts)${tail} LIMIT ?`
  );
}

function topRowsSql({ columns, predicates, tail }) {
  return (
    `WITH top AS MATERIALIZED (SELECT f.id AS tid, s.r AS r FROM (SELECT rowid AS rid, bm25(memories_fts) AS r FROM memories_fts ` +
    `WHERE memories_fts MATCH ? ORDER BY r LIMIT ?) s CROSS JOIN memories_fts f ON f.rowid = s.rid), ` +
    `n AS (SELECT count(*) AS cnt, max(r) AS rk FROM top), ` +
    `ranked AS MATERIALIZED (SELECT top.tid AS ranked_id, top.r AS ranked_rank, m.updated_at AS ranked_updated ` +
    `FROM top CROSS JOIN memories m ON m.id = top.tid WHERE 1=1${predicates}), ` +
    `edge AS (SELECT ranked_rank AS edge_rank, ranked_updated AS edge_updated FROM ranked ` +
    `ORDER BY ranked_rank, ranked_updated DESC LIMIT 1 OFFSET ?), ` +
    `picked AS MATERIALIZED (SELECT pick_id, pick_rank, pick_ord FROM (SELECT ranked_id AS pick_id, ranked_rank AS pick_rank, ` +
    `row_number() OVER (ORDER BY ranked_rank${tail.replace(TODAY_UPDATED, RANKED_UPDATED)}) AS pick_ord ` +
    `FROM ranked LEFT JOIN edge CROSS JOIN memories m ON m.id = ranked_id ` +
    `WHERE edge_rank IS NULL OR ranked_rank < edge_rank OR (ranked_rank = edge_rank AND ranked_updated >= edge_updated)) ` +
    `WHERE pick_ord <= ?), ` +
    `kept AS (SELECT count(*) AS cnt, max(pick_rank) AS last_rank FROM picked) ` +
    `SELECT ${columns}, picked.pick_ord AS top_ord, n.cnt AS top_count, n.rk AS top_worst, kept.cnt AS top_kept, kept.last_rank AS top_last ` +
    `FROM n JOIN kept LEFT JOIN picked ON (n.cnt < ? OR (kept.cnt = ? AND kept.last_rank < n.rk)) ` +
    `LEFT JOIN memories m ON m.id = picked.pick_id`
  );
}

const idsOf = (rows) => JSON.stringify(rows.map((row) => row.id));
const byPickOrder = (a, b) => a.top_ord - b.top_ord;

function topAnswer(policy, rows, topRows, limit) {
  const first = rows[0];
  if (first === undefined) return { outcome: 'filtered', ids: '[]' };
  const outcome = policy.outcomeOf(first, topRows, limit);
  return { outcome, ids: outcome === 'exact' && first.top_kept > 0 ? idsOf(rows.sort(byPickOrder)) : '[]' };
}

async function loadPolicy() {
  const { ftsTopNarrowSkipped, ftsTopOutcome, ftsTopSkipped, noteFtsTop, noteFtsTopNarrow } =
    await import('../../dist/store/sqlite/recall/fts-top-skip.js');
  return {
    outcomeOf: ftsTopOutcome,
    skipped: ftsTopSkipped,
    note: noteFtsTop,
    narrowSkipped: ftsTopNarrowSkipped,
    noteNarrow: noteFtsTopNarrow,
  };
}

function measure(db, policy, query) {
  const { match, rest, limit } = query;
  const topRows = TOP_ROWS_PER_LIMIT * limit;
  const narrowRows = Math.ceil(NARROW_TOP_ROWS_PER_LIMIT * limit);
  const topParams = (rows) => [match, rows, ...rest, limit - 1, limit, rows, limit];
  const [today, top, narrow] = timedPair(db, [
    { sql: todaySql(query), params: [match, ...rest, limit] },
    { sql: topRowsSql(query), params: topParams(topRows) },
    { sql: topRowsSql(query), params: topParams(narrowRows) },
  ]);
  const answer = topAnswer(policy, top.rows, topRows, limit);
  const narrowAnswer = topAnswer(policy, narrow.rows, narrowRows, limit);
  const filterKey = JSON.stringify([query.predicates, rest]);
  return {
    filterKey,
    tieKey: JSON.stringify([match, limit, filterKey]),
    todayMs: today.ms,
    todayIds: idsOf(today.rows),
    topMs: top.ms,
    outcome: answer.outcome,
    topIds: answer.ids,
    narrowMs: narrow.ms,
    narrowOutcome: narrowAnswer.outcome,
    narrowIds: narrowAnswer.ids,
  };
}

function adaptiveRun(policy, measured, count, freshTies = false) {
  const handle = {};
  return Array.from({ length: count }, (_, i) => {
    const m = measured[i % measured.length];
    const tieKey = freshTies ? `${m.tieKey}#${i}` : m.tieKey;
    if (policy.skipped(handle, m.filterKey, tieKey)) {
      return { ms: m.todayMs, ids: m.todayIds, fellBack: true };
    }
    let narrowMs = 0;
    if (!policy.narrowSkipped(handle, m.filterKey)) {
      narrowMs = m.narrowMs;
      policy.noteNarrow(handle, m.filterKey, m.narrowOutcome);
      if (m.narrowOutcome === 'exact') {
        policy.note(handle, m.filterKey, tieKey, m.narrowOutcome);
        return { ms: narrowMs, ids: m.narrowIds, fellBack: false };
      }
    }
    policy.note(handle, m.filterKey, tieKey, m.outcome);
    return m.outcome === 'exact'
      ? { ms: narrowMs + m.topMs, ids: m.topIds, fellBack: false }
      : { ms: narrowMs + m.topMs + m.todayMs, ids: m.todayIds, fellBack: true };
  });
}

function routeResults(measured, adaptive) {
  return {
    today: measured.map((m) => ({ ms: m.todayMs, ids: m.todayIds, fellBack: false })),
    top_rows: measured.map((m) => ({
      ms: m.outcome === 'exact' ? m.topMs : m.topMs + m.todayMs,
      ids: m.outcome === 'exact' ? m.topIds : m.todayIds,
      fellBack: m.outcome !== 'exact',
    })),
    adaptive,
  };
}

function summarise(route, results, today) {
  const ms = results.map((result) => result.ms);
  const summary = {
    median_ms: +median(ms).toFixed(1),
    mean_ms: +mean(ms).toFixed(1),
    p90_ms: +p90(ms).toFixed(1),
  };
  if (route !== 'today') {
    summary.same_order = `${results.filter((result, i) => result.ids === today[i].ids).length}/${results.length}`;
    summary.fallback = results.filter((result) => result.fellBack).length;
  }
  return summary;
}

function replayCase(db, policy, { name, queries, freshTies = false }, storeRows) {
  if (queries.length === 0) {
    throw new Error(`${name}: no captured FTS candidate query in a form this script reads`);
  }
  const measured = queries.map((query) => measure(db, policy, query));
  const routes = routeResults(measured, adaptiveRun(policy, measured, measured.length));
  const result = { case: name, store_rows: storeRows, replayed: queries.length };
  for (const route of ROUTES) result[route] = summarise(route, routes[route], routes.today);
  const warm = adaptiveRun(policy, measured, WARM_QUERIES, freshTies);
  const warmToday = Array.from({ length: WARM_QUERIES }, (_, i) => routes.today[i % measured.length]);
  result.adaptive_warm = {
    mean_ms: +mean(warm.map((r) => r.ms)).toFixed(1),
    today_mean_ms: +mean(warmToday.map((r) => r.ms)).toFixed(1),
  };
  return result;
}

function capturedQueries(file) {
  const captured = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => parseCapture(JSON.parse(line)))
    .filter((query) => query !== null);
  return oneQueryPerRecall(captured);
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function zipfWords(rng, vocabulary, prefix = 'w') {
  const cumulative = [];
  let total = 0;
  for (let rank = 0; rank < vocabulary; rank++) cumulative.push((total += 1 / (rank + 1)));
  return () => {
    const point = rng() * total;
    let low = 0;
    let high = vocabulary - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (cumulative[mid] < point) low = mid + 1;
      else high = mid;
    }
    return `${prefix}${low}`;
  };
}

function syntheticCase(name, tenant, queries, columns, freshTies = false) {
  return {
    name: `synthetic ${name}`,
    freshTies,
    queries: queries.map((match) => ({
      columns,
      predicates: SYNTHETIC_PREDICATES,
      tail: SYNTHETIC_TAIL,
      match,
      rest: [tenant, 'unknown:legacy'],
      limit: SYNTHETIC_LIMIT,
    })),
  };
}

const phrases = (terms) => terms.map((term) => `"${term}"`).join(' OR ');

function seedAdded(db, insert, rng) {
  const word = zipfWords(rng, 300, 'x');
  const text = (words) => Array.from({ length: words }, word).join(' ');
  db.exec('BEGIN');
  for (let i = 0; i < LONG_NOTES; i++) insert('long', `lng0 lng1 lng2 lng3 ${text(LONG_NOTE_WORDS)}`);
  for (let i = 0; i < TIED_ROWS; i++) insert('mixed', 'tiedword');
  for (let k = 0; k < UNRELATED_WORDS; k++) {
    for (let i = 0; i < UNRELATED_ROWS_PER_WORD; i++) {
      insert('mixed', `uq${k} ${text(8 + Math.floor(rng() * 23))}`);
    }
  }
  db.exec('COMMIT');
}

function addedCases(rng, columns) {
  const markers = () => {
    const chosen = ['lng0', 'lng1', 'lng2', 'lng3'].filter(() => rng() < 0.5);
    return phrases(chosen.length > 0 ? chosen : ['lng0']);
  };
  const unrelated = () => phrases([`uq${Math.floor(rng() * UNRELATED_WORDS)}`]);
  const long = Array.from({ length: SYNTHETIC_QUERIES }, markers);
  const mixed = Array.from({ length: SYNTHETIC_QUERIES }, (_, i) =>
    i % 2 === 0 ? phrases(['tiedword']) : unrelated(),
  );
  const tiedNew = Array.from({ length: SYNTHETIC_QUERIES }, (_, i) => phrases(['tiedword', `zz${i}`]));
  return [
    syntheticCase('long notes', 'long', long, columns),
    syntheticCase('mixed, tied and unrelated', 'mixed', mixed, columns),
    syntheticCase('mixed, each tied query new', 'mixed', tiedNew, columns, true),
  ];
}

function seedShortLong(db, insert, rng) {
  const word = zipfWords(rng, 300, 'x');
  const text = (words) => Array.from({ length: words }, word).join(' ');
  db.exec('BEGIN');
  for (let i = 0; i < SHORT_WINNERS; i++) insert('shortlong', `shl0 shl1 ${text(8 + Math.floor(rng() * 23))}`);
  for (let i = 0; i < LONG_LOSERS; i++) insert('shortlong', `shl0 shl1 ${text(LONG_NOTE_WORDS)}`);
  db.exec('COMMIT');
}

function shortLongCase(rng, columns) {
  const queries = Array.from({ length: SYNTHETIC_QUERIES }, () => phrases(rng() < 0.5 ? ['shl0'] : ['shl0', 'shl1']));
  return syntheticCase('short winners, long losers', 'shortlong', queries, columns);
}

async function seedSynthetic(dir, rows) {
  const { DEFAULT_HALF_LIFE_DAYS } = await import('../../dist/base/memory/strength.js');
  const { createMemoryWire, initStore, upsertEntryRowWire } = await import('../../dist/entry/testing.js');
  const { openHippoDb, closeHippoDb } = await import('../../dist/db/index.js');
  const { MEMORY_SEARCH_COLUMNS } = await import('../../dist/store/sqlite/runtime/rows.js');
  initStore(dir);
  const rng = mulberry32(20261130);
  const word = zipfWords(rng, 300);
  const tenants = [
    ['few', 20],
    ['five_percent', Math.floor(rows * 0.05)],
    ['most', rows - 20 - Math.floor(rows * 0.05)],
  ];
  const owner = tenants.flatMap(([tenant, count]) => Array(count).fill(tenant));
  for (let i = owner.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [owner[i], owner[j]] = [owner[j], owner[i]];
  }
  const insert = (db, tenant, text) => {
    upsertEntryRowWire(db, {
      ...createMemoryWire(text, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
      tenant_id: tenant,
    });
  };
  const db = openHippoDb(dir);
  try {
    db.exec('BEGIN');
    owner.forEach((tenant) => {
      const text = ['common', ...Array.from({ length: 8 + Math.floor(rng() * 23) }, word)].join(' ');
      insert(db, tenant, text);
    });
    db.exec('COMMIT');
    const addedRng = mulberry32(20261201);
    seedAdded(db, (tenant, text) => insert(db, tenant, text), addedRng);
    const shortLongRng = mulberry32(20261202);
    seedShortLong(db, (tenant, text) => insert(db, tenant, text), shortLongRng);
    db.prepare(
      `UPDATE memories SET updated_at = datetime(?, '+' || rowid || ' seconds') WHERE tenant_id IN (${ADDED_TENANTS.map(() => '?').join(', ')})`,
    ).run(FIXED_CLOCK, ...ADDED_TENANTS);
    const original = tenants.map(([tenant]) => ({
      name: `synthetic ${tenant}`,
      queries: Array.from({ length: SYNTHETIC_QUERIES }, () => {
        const terms = new Set(['common']);
        for (let i = 0; i < 2 + Math.floor(rng() * 3); i++) terms.add(`w${Math.floor(rng() * 300)}`);
        return {
          columns: MEMORY_SEARCH_COLUMNS,
          predicates: SYNTHETIC_PREDICATES,
          tail: SYNTHETIC_TAIL,
          match: phrases([...terms]),
          rest: [tenant, 'unknown:legacy'],
          limit: SYNTHETIC_LIMIT,
        };
      }),
    }));
    return [
      ...original,
      ...addedCases(addedRng, MEMORY_SEARCH_COLUMNS),
      shortLongCase(shortLongRng, MEMORY_SEARCH_COLUMNS),
    ];
  } finally {
    closeHippoDb(db);
  }
}

async function openAndReplay(path, cases) {
  const policy = await loadPolicy();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const storeRows = db.prepare('SELECT count(*) AS n FROM memories').get().n;
    for (const replayed of cases) {
      console.log(JSON.stringify(replayCase(db, policy, replayed, storeRows)));
    }
  } finally {
    db.close();
  }
}

async function replayCaptures(mode, path, files) {
  const cases = files.map((file) => ({ name: basename(file), queries: capturedQueries(file) }));
  if (mode === '--store') return openAndReplay(path, cases);
  return withTempDir('hippo-fts-replay-', async (dir) => {
    const copy = join(dir, 'hippo.db');
    snapshot(path, copy);
    await openAndReplay(copy, cases);
  });
}

function replaySynthetic() {
  return withTempDir('hippo-fts-synthetic-', async (dir) => {
    const cases = await seedSynthetic(dir, SYNTHETIC_ROWS);
    await openAndReplay(join(dir, 'hippo.db'), cases);
  });
}

async function main(argv) {
  const synthetic = argv.includes('--synthetic');
  const [mode, path, ...files] = argv.filter((arg) => arg !== '--synthetic');
  const real = mode === '--source' || mode === '--store';
  if (!(real ? path !== undefined && files.length > 0 : mode === undefined && synthetic)) {
    console.error(USAGE);
    return 2;
  }
  if (real) await replayCaptures(mode, path, files);
  if (synthetic) await replaySynthetic();
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  },
);
