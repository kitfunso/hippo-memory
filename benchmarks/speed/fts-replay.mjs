#!/usr/bin/env node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const TOP_ROWS_PER_LIMIT = 3;
const RUNS = 5;
const CAPTURED_SQL =
  /SELECT\s+([\s\S]*?)\s+FROM memories m\s+JOIN memories_fts f ON f\.id = m\.id\s+WHERE memories_fts MATCH \?([\s\S]*?)\s+ORDER BY bm25\(memories_fts\)([\s\S]*?)\s+LIMIT \?\s*$/;

const USAGE = `usage: node benchmarks/speed/fts-replay.mjs (--source <hippo.db> | --store <copy.db>) <capture.jsonl>...
  --source  copies the store read-only (VACUUM INTO) into a temp folder, replays on the copy, then deletes it
  --store   replays on a store copy you made yourself
Each capture line is {sql, params}: the FTS candidate query a recall ran. Prints one JSON line per capture file.`;

function median(values) {
  return [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];
}

function p90(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(0.9 * (values.length - 1))];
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

function topRowsSql([, columns, predicates, tail]) {
  return (
    `WITH top AS (SELECT id AS tid, rank AS r FROM memories_fts WHERE memories_fts MATCH ? ORDER BY rank LIMIT ?), ` +
    `n AS (SELECT count(*) AS cnt, max(r) AS rk FROM top) ` +
    `SELECT ${columns}, top.r AS top_rank, n.cnt AS top_count, n.rk AS top_worst ` +
    `FROM top JOIN n JOIN memories m ON m.id = top.tid WHERE 1=1${predicates} ORDER BY top.r${tail} LIMIT ?`
  );
}

function topRowsAreExact(rows, topRows, limit) {
  const last = rows.at(-1);
  if (last === undefined) return false;
  return last.top_count < topRows || (rows.length === limit && last.top_rank < last.top_worst);
}

function replayOne(db, capture) {
  const parts = CAPTURED_SQL.exec(capture.sql);
  if (!parts || parts[2].includes('f.')) return null;
  const [match, ...rest] = capture.params;
  const limit = rest.pop();
  const topRows = TOP_ROWS_PER_LIMIT * limit;
  const today = timed(db, capture.sql, capture.params);
  const top = timed(db, topRowsSql(parts), [match, topRows, ...rest, limit]);
  const exact = topRowsAreExact(top.rows, topRows, limit);
  const answer = exact ? top.rows : today.rows;
  return {
    todayMs: today.ms,
    newMs: exact ? top.ms : top.ms + today.ms,
    fellBack: !exact,
    same: JSON.stringify(answer.map((r) => r.id)) === JSON.stringify(today.rows.map((r) => r.id)),
  };
}

function replayFile(db, file, storeRows) {
  const captures = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const results = captures.map((capture) => replayOne(db, capture)).filter((r) => r !== null);
  const today = results.map((r) => r.todayMs);
  const now = results.map((r) => r.newMs);
  return {
    file: basename(file),
    store_rows: storeRows,
    replayed: results.length,
    today_median_ms: +median(today).toFixed(1),
    today_p90_ms: +p90(today).toFixed(1),
    new_median_ms: +median(now).toFixed(1),
    new_p90_ms: +p90(now).toFixed(1),
    same_order: `${results.filter((r) => r.same).length}/${results.length}`,
    fallback: results.filter((r) => r.fellBack).length,
  };
}

function main(argv) {
  const [mode, path, ...files] = argv;
  if ((mode !== '--source' && mode !== '--store') || path === undefined || files.length === 0) {
    console.error(USAGE);
    return 2;
  }
  const copy = mode === '--source' ? snapshot(path) : { dir: null, copy: path };
  const db = new DatabaseSync(copy.copy, { readOnly: true });
  try {
    const storeRows = db.prepare('SELECT count(*) AS n FROM memories').get().n;
    for (const file of files) console.log(JSON.stringify(replayFile(db, file, storeRows)));
    return 0;
  } finally {
    db.close();
    if (copy.dir !== null) rmSync(copy.dir, { recursive: true, force: true });
  }
}

process.exitCode = main(process.argv.slice(2));
