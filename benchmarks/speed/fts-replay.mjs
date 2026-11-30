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
const TOP_ROWS_QUERY =
  /^WITH top AS \(SELECT id AS tid, rank AS r FROM memories_fts WHERE memories_fts MATCH \?(?: AND rank MATCH 'bm25\(\)')? ORDER BY rank LIMIT \?\), n AS \(SELECT count\(\*\) AS cnt, max\(r\) AS rk FROM top\) SELECT (.+?), top\.r AS top_rank, n\.cnt AS top_count, n\.rk AS top_worst FROM top JOIN n JOIN memories m ON m\.id = top\.tid WHERE 1=1(.*?) ORDER BY top\.r(.*?) LIMIT \?$/;
const ROUTES = ['today', 'top_rows', 'prefilter', 'adaptive'];

const USAGE = `usage: node benchmarks/speed/fts-replay.mjs [--synthetic] [(--source <hippo.db> | --store <copy.db>) <capture.jsonl>...]
  --source     copies the store read-only (VACUUM INTO) into a temp folder, replays on the copy, then deletes it
  --store      replays on a store copy you made yourself
  --synthetic  seeds a temp store of ${SYNTHETIC_ROWS} generated rows (no private text), needs \`npm run build\`, and replays three tenants:
               20 rows, 5% and 95% of the store
A capture line is {sql, params}: the FTS candidate query a recall ran, in the shape of any release since the query was added.
Prints one JSON line per case with the median, mean and p90 milliseconds of four routes:
  today      the query that joins every match and sorts them all
  top_rows   ranks the FTS rows alone, joins the best ${TOP_ROWS_PER_LIMIT} x limit, and runs today's query when that cannot prove the answer
  prefilter  top_rows with the filters applied inside the ranked FTS step
  adaptive   top_rows that skips itself for a while after it fell back for too few admitted rows: the shipped route, read from dist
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

function snapshot(source) {
  const dir = mkdtempSync(join(tmpdir(), 'hippo-fts-replay-'));
  const copy = join(dir, 'hippo.db');
  const origin = new DatabaseSync(source, { readOnly: true });
  try {
    origin.prepare('VACUUM INTO ?').run(copy);
  } finally {
    origin.close();
  }
  return { dir, copy };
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

function parseCapture({ sql, params }) {
  const text = sql.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim();
  const today = TODAY_QUERY.exec(text);
  const top = today ? null : TOP_ROWS_QUERY.exec(text);
  const parts = today ?? top;
  if (!parts || parts[2].includes('f.')) return null;
  const [match, ...rest] = top ? params.slice(0, 1).concat(params.slice(2)) : params;
  const limit = rest.pop();
  return { columns: parts[1], predicates: parts[2], tail: parts[3], match, rest, limit };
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
    `n AS (SELECT count(*) AS cnt, max(r) AS rk FROM top) ` +
    `SELECT ${columns}, top.r AS top_rank, n.cnt AS top_count, n.rk AS top_worst ` +
    `FROM top JOIN n JOIN memories m ON m.id = top.tid WHERE 1=1${predicates} ORDER BY top.r${tail} LIMIT ?`
  );
}

function prefilterSql({ columns, predicates, tail }) {
  return (
    `WITH top AS (SELECT id AS tid, rank AS r FROM memories_fts WHERE memories_fts MATCH ? AND rank MATCH 'bm25()' ` +
    `AND id IN (SELECT m.id FROM memories m WHERE 1=1${predicates}) ORDER BY rank LIMIT ?), ` +
    `n AS (SELECT count(*) AS cnt, max(r) AS rk FROM top) ` +
    `SELECT ${columns}, top.r AS top_rank, n.cnt AS top_count, n.rk AS top_worst ` +
    `FROM top JOIN n JOIN memories m ON m.id = top.tid ORDER BY top.r${tail} LIMIT ?`
  );
}

function topRowsAreExact(rows, topRows, limit) {
  const last = rows.at(-1);
  if (last === undefined) return false;
  return last.top_count < topRows || (rows.length === limit && last.top_rank < last.top_worst);
}

async function loadSkip() {
  const { ftsTopSkipped, noteFtsTop } = await import('../../dist/store/sqlite/recall/fts-top-skip.js');
  return { skipped: ftsTopSkipped, note: noteFtsTop };
}

function measure(db, query) {
  const { match, rest, limit } = query;
  const topRows = TOP_ROWS_PER_LIMIT * limit;
  const today = timed(db, todaySql(query), [match, ...rest, limit]);
  const top = timed(db, topRowsSql(query), [match, topRows, ...rest, limit]);
  const pre = timed(db, prefilterSql(query), [match, ...rest, topRows, limit]);
  const topExact = topRowsAreExact(top.rows, topRows, limit);
  return {
    key: JSON.stringify([query.predicates, rest]),
    today,
    top,
    pre,
    topExact,
    preExact: topRowsAreExact(pre.rows, topRows, limit),
    sparse: !topExact && top.rows.length < limit,
  };
}

function adaptiveRun(skip, measured, count) {
  const handle = {};
  return Array.from({ length: count }, (_, i) => {
    const m = measured[i % measured.length];
    if (skip.skipped(handle, m.key)) return { ms: m.today.ms, rows: m.today.rows, fellBack: true };
    skip.note(handle, m.key, m.sparse);
    return m.topExact
      ? { ms: m.top.ms, rows: m.top.rows, fellBack: false }
      : { ms: m.top.ms + m.today.ms, rows: m.today.rows, fellBack: true };
  });
}

const idsOf = (rows) => JSON.stringify(rows.map((row) => row.id));

function routeResults(measured, adaptive) {
  const exactOrToday = (m, exact, found) => (exact ? found.rows : m.today.rows);
  return {
    today: measured.map((m) => ({ ms: m.today.ms, rows: m.today.rows, fellBack: false })),
    top_rows: measured.map((m) => ({
      ms: m.topExact ? m.top.ms : m.top.ms + m.today.ms,
      rows: exactOrToday(m, m.topExact, m.top),
      fellBack: !m.topExact,
    })),
    prefilter: measured.map((m) => ({
      ms: m.preExact ? m.pre.ms : m.pre.ms + m.today.ms,
      rows: exactOrToday(m, m.preExact, m.pre),
      fellBack: !m.preExact,
    })),
    adaptive,
  };
}

function summarise(route, results, today) {
  const ms = results.map((result) => result.ms);
  const summary = { median_ms: +median(ms).toFixed(1), mean_ms: +mean(ms).toFixed(1), p90_ms: +p90(ms).toFixed(1) };
  if (route !== 'today') {
    summary.same_order = `${results.filter((result, i) => idsOf(result.rows) === idsOf(today[i].rows)).length}/${results.length}`;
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
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => parseCapture(JSON.parse(line)))
    .filter((query) => query !== null);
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

async function seedSynthetic(rows) {
  const { DEFAULT_HALF_LIFE_DAYS } = await import('../../dist/base/memory/strength.js');
  const { createMemoryWire, initStore, upsertEntryRowWire } = await import('../../dist/entry/testing.js');
  const { openHippoDb, closeHippoDb } = await import('../../dist/db/index.js');
  const { MEMORY_SEARCH_COLUMNS } = await import('../../dist/store/sqlite/runtime/rows.js');
  const dir = mkdtempSync(join(tmpdir(), 'hippo-fts-synthetic-'));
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
  db.exec('BEGIN');
  owner.forEach((tenant) => {
    const text = ['common', ...Array.from({ length: 8 + Math.floor(rng() * 23) }, word)].join(' ');
    upsertEntryRowWire(db, {
      ...createMemoryWire(text, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
      tenant_id: tenant,
    });
  });
  db.exec('COMMIT');
  closeHippoDb(db);
  const cases = tenants.map(([tenant]) => ({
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
  return { dir, path: join(dir, 'hippo.db'), cases };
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

async function main(argv) {
  const synthetic = argv.includes('--synthetic');
  const [mode, path, ...files] = argv.filter((arg) => arg !== '--synthetic');
  const real = mode === '--source' || mode === '--store';
  if (!(real ? path !== undefined && files.length > 0 : mode === undefined && synthetic)) {
    console.error(USAGE);
    return 2;
  }
  if (real) {
    const copy = mode === '--source' ? snapshot(path) : { dir: null, copy: path };
    try {
      await openAndReplay(
        copy.copy,
        files.map((file) => ({ name: basename(file), queries: capturedQueries(file) })),
      );
    } finally {
      if (copy.dir !== null) rmSync(copy.dir, { recursive: true, force: true });
    }
  }
  if (synthetic) {
    const store = await seedSynthetic(SYNTHETIC_ROWS);
    try {
      await openAndReplay(store.path, store.cases);
    } finally {
      rmSync(store.dir, { recursive: true, force: true });
    }
  }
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
