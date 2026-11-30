#!/usr/bin/env node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const TOP_ROWS_PER_LIMIT = 3;
const RUNS = 5;
const WARM_QUERIES = 1000;
const SYNTHETIC_ROWS = 40_000;
const SYNTHETIC_QUERIES = 40;
const SYNTHETIC_LIMIT = 100;
const SYNTHETIC_PREDICATES = ` AND m.tenant_id = ? AND m.kind != 'archived' AND (m.scope IS NULL OR (m.scope NOT IN (?) AND m.scope NOT LIKE '%:private:%')) AND m.superseded_by IS NULL`;
const SYNTHETIC_TAIL = ', m.updated_at DESC, m.content ASC, m.id ASC';
const TODAY_QUERY =
  /^SELECT (.+?) FROM memories m JOIN memories_fts f ON f\.id = m\.id WHERE memories_fts MATCH \?(.*?) ORDER BY bm25\(memories_fts\)(.*?) LIMIT \?$/;
const EARLIER_TOP_QUERY =
  /^WITH top AS \(SELECT id AS tid, rank AS r FROM memories_fts WHERE memories_fts MATCH \?(?: AND rank MATCH 'bm25\(\)')? ORDER BY rank LIMIT \?\), n AS \(SELECT count\(\*\) AS cnt, max\(r\) AS rk FROM top\) SELECT (.+?), top\.r AS top_rank, n\.cnt AS top_count, n\.rk AS top_worst FROM top JOIN n JOIN memories m ON m\.id = top\.tid WHERE 1=1(.*?) ORDER BY top\.r(.*?) LIMIT \?$/;
const TOP_QUERY =
  /^WITH top AS \(SELECT id AS tid, rank AS r FROM memories_fts WHERE memories_fts MATCH \? AND rank MATCH 'bm25\(\)' ORDER BY rank LIMIT \?\), n AS \(SELECT count\(\*\) AS cnt, max\(r\) AS rk FROM top\), picked AS MATERIALIZED \(SELECT (.+?), m\.updated_at AS pick_updated, top\.r AS pick_rank FROM top CROSS JOIN memories m ON m\.id = top\.tid WHERE 1=1(.*?) ORDER BY top\.r(.*?) LIMIT \?\), kept AS .*$/;
const ROUTES = ['today', 'top_rows', 'adaptive'];

const USAGE = `usage: node benchmarks/speed/fts-replay.mjs [--synthetic] [(--source <hippo.db> | --store <copy.db>) <capture.jsonl>...]
  --source     copies the store read-only (VACUUM INTO) into a temp folder, replays on the copy, then deletes it
  --store      replays on a store copy you made yourself
  --synthetic  seeds a temp store of ${SYNTHETIC_ROWS} generated rows (no private text), needs \`npm run build\`, and replays three tenants:
               20 rows, 5% and 95% of the store
A capture line is {sql, params}: the FTS candidate query a recall ran, in the shape of master or of any version of the top-rows query.
A top-rows query followed by the same query in today's shape is one recall that fell back, and counts once.
Prints one JSON line per case with the median, mean and p90 milliseconds of three routes:
  today      the query that joins every match and sorts them all
  top_rows   ranks the FTS rows alone, joins the best ${TOP_ROWS_PER_LIMIT} x limit, and runs today's query when that cannot prove the answer
  adaptive   top_rows that skips itself for a while after a full window could not prove the answer: the shipped route, read from dist
Each case also prints adaptive_warm, the mean over ${WARM_QUERIES} queries on one handle, which spreads the cost of the first failed try.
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

function timed(db, sql, params) {
  const statement = db.prepare(sql);
  statement.all(...params);
  const samples = [];
  let rows = [];
  for (let run = 0; run < RUNS; run++) {
    const start = performance.now();
    rows = statement.all(...params);
    samples.push(performance.now() - start);
  }
  return { ms: median(samples), rows };
}

function parsedQuery(form, parts, params) {
  if (parts[2].includes('f.')) return null;
  const [match, ...rest] = params;
  const limit = rest.pop();
  return { form, columns: parts[1], predicates: parts[2], tail: parts[3], match, rest, limit };
}

function parseCapture({ sql, params }) {
  const text = sql.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim();
  const today = TODAY_QUERY.exec(text);
  if (today) return parsedQuery('today', today, params);
  const earlier = EARLIER_TOP_QUERY.exec(text);
  if (earlier) return parsedQuery('top', earlier, [params[0], ...params.slice(2)]);
  const top = TOP_QUERY.exec(text);
  if (top) return parsedQuery('top', top, [params[0], ...params.slice(2, -2)]);
  return null;
}

function isFallbackOf(top, query) {
  return (
    top !== null &&
    top.form === 'top' &&
    query.form === 'today' &&
    top.match === query.match &&
    top.predicates === query.predicates &&
    top.limit === query.limit &&
    JSON.stringify(top.rest) === JSON.stringify(query.rest)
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
    `WITH top AS (SELECT id AS tid, rank AS r FROM memories_fts WHERE memories_fts MATCH ? AND rank MATCH 'bm25()' ORDER BY rank LIMIT ?), ` +
    `n AS (SELECT count(*) AS cnt, max(r) AS rk FROM top), ` +
    `picked AS MATERIALIZED (SELECT ${columns}, m.updated_at AS pick_updated, top.r AS pick_rank ` +
    `FROM top CROSS JOIN memories m ON m.id = top.tid WHERE 1=1${predicates} ORDER BY top.r${tail} LIMIT ?), ` +
    `kept AS (SELECT count(*) AS cnt, max(pick_rank) AS last_rank FROM picked) ` +
    `SELECT picked.*, n.cnt AS top_count, n.rk AS top_worst, kept.cnt AS top_kept, kept.last_rank AS top_last ` +
    `FROM n JOIN kept LEFT JOIN picked ON (n.cnt < ? OR (kept.cnt = ? AND kept.last_rank < n.rk)) ` +
    `ORDER BY picked.pick_rank, picked.pick_updated DESC, picked.content ASC, picked.id ASC`
  );
}

const idsOf = (rows) => JSON.stringify(rows.map((row) => row.id));

function topAnswer(rows, topRows, limit) {
  const first = rows[0];
  if (first === undefined) return { exact: false, ids: '[]' };
  const holdsEveryMatch = first.top_count < topRows;
  const holdsEveryBetterRank =
    first.top_kept === limit && first.top_last !== null && first.top_worst !== null && first.top_last < first.top_worst;
  const exact = holdsEveryMatch || holdsEveryBetterRank;
  return { exact, ids: exact && first.top_kept > 0 ? idsOf(rows) : '[]' };
}

async function loadSkip() {
  const { ftsTopSkipped, noteFtsTop } = await import('../../dist/store/sqlite/recall/fts-top-skip.js');
  return { skipped: ftsTopSkipped, note: noteFtsTop };
}

function measure(db, query) {
  const { match, rest, limit } = query;
  const topRows = TOP_ROWS_PER_LIMIT * limit;
  const today = timed(db, todaySql(query), [match, ...rest, limit]);
  const top = timed(db, topRowsSql(query), [match, topRows, ...rest, limit, topRows, limit]);
  const answer = topAnswer(top.rows, topRows, limit);
  return {
    key: JSON.stringify([query.predicates, rest]),
    todayMs: today.ms,
    todayIds: idsOf(today.rows),
    topMs: top.ms,
    topExact: answer.exact,
    topIds: answer.ids,
  };
}

function adaptiveRun(skip, measured, count) {
  const handle = {};
  return Array.from({ length: count }, (_, i) => {
    const m = measured[i % measured.length];
    if (skip.skipped(handle, m.key)) return { ms: m.todayMs, ids: m.todayIds, fellBack: true };
    skip.note(handle, m.key, !m.topExact);
    return m.topExact
      ? { ms: m.topMs, ids: m.topIds, fellBack: false }
      : { ms: m.topMs + m.todayMs, ids: m.todayIds, fellBack: true };
  });
}

function routeResults(measured, adaptive) {
  return {
    today: measured.map((m) => ({ ms: m.todayMs, ids: m.todayIds, fellBack: false })),
    top_rows: measured.map((m) => ({
      ms: m.topExact ? m.topMs : m.topMs + m.todayMs,
      ids: m.topExact ? m.topIds : m.todayIds,
      fellBack: !m.topExact,
    })),
    adaptive,
  };
}

function summarise(route, results, today) {
  const ms = results.map((result) => result.ms);
  const summary = { median_ms: +median(ms).toFixed(1), mean_ms: +mean(ms).toFixed(1), p90_ms: +p90(ms).toFixed(1) };
  if (route !== 'today') {
    summary.same_order = `${results.filter((result, i) => result.ids === today[i].ids).length}/${results.length}`;
    summary.fallback = results.filter((result) => result.fellBack).length;
  }
  return summary;
}

function replayCase(db, skip, name, queries, storeRows) {
  if (queries.length === 0) throw new Error(`${name}: no captured FTS candidate query in a form this script reads`);
  const measured = queries.map((query) => measure(db, query));
  const routes = routeResults(measured, adaptiveRun(skip, measured, measured.length));
  const result = { case: name, store_rows: storeRows, replayed: queries.length };
  for (const route of ROUTES) result[route] = summarise(route, routes[route], routes.today);
  const warm = adaptiveRun(skip, measured, WARM_QUERIES);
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

function zipfWords(rng, vocabulary) {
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
    return `w${low}`;
  };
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
  const db = openHippoDb(dir);
  try {
    db.exec('BEGIN');
    owner.forEach((tenant) => {
      const text = ['common', ...Array.from({ length: 8 + Math.floor(rng() * 23) }, word)].join(' ');
      upsertEntryRowWire(db, {
        ...createMemoryWire(text, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
        tenant_id: tenant,
      });
    });
    db.exec('COMMIT');
  } finally {
    closeHippoDb(db);
  }
  return tenants.map(([tenant]) => ({
    name: `synthetic ${tenant}`,
    queries: Array.from({ length: SYNTHETIC_QUERIES }, () => {
      const terms = new Set(['common']);
      for (let i = 0; i < 2 + Math.floor(rng() * 3); i++) terms.add(`w${Math.floor(rng() * 300)}`);
      return {
        columns: MEMORY_SEARCH_COLUMNS,
        predicates: SYNTHETIC_PREDICATES,
        tail: SYNTHETIC_TAIL,
        match: [...terms].map((term) => `"${term}"`).join(' OR '),
        rest: [tenant, 'unknown:legacy'],
        limit: SYNTHETIC_LIMIT,
      };
    }),
  }));
}

async function openAndReplay(path, cases) {
  const skip = await loadSkip();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const storeRows = db.prepare('SELECT count(*) AS n FROM memories').get().n;
    for (const { name, queries } of cases) console.log(JSON.stringify(replayCase(db, skip, name, queries, storeRows)));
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
