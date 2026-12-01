#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BLOCKING, relativeTo, splitTestId } from './report.mjs';
import { sqlVariants } from './sql-plants.mjs';

const VITEST = 'node_modules/vitest/vitest.mjs';
const CONFIG = 'scripts/prune/vitest.plants.config.ts';
const TMP = '.stryker-tmp/clause-plants';
const slash = (path) => path.replaceAll('\\', '/');

export function caseResults(vitestReport, root) {
  const results = new Map();
  for (const file of vitestReport.testResults ?? []) {
    const rel = relativeTo(root, file.name);
    for (const a of file.assertionResults ?? []) {
      results.set(`${rel}#${[...a.ancestorTitles, a.title].join(' > ')}`, a.status);
    }
  }
  return results;
}

export function readDiscovery(lines) {
  const statements = new Map();
  for (const line of lines) {
    const { sql, sites, cases, invalid } = JSON.parse(line);
    const s = statements.get(sql) ?? { sql, sites: new Set(), cases: new Set(), invalid: {} };
    Object.assign(s.invalid, invalid);
    for (const site of sites) s.sites.add(site);
    for (const c of cases) s.cases.add(c);
    statements.set(sql, s);
  }
  return statements;
}

function located(site) {
  const at = site.lastIndexOf(':');
  return { file: site.slice(0, at), line: Number(site.slice(at + 1)) };
}

export function plantsOf(statements) {
  const plants = [];
  const sorted = [...statements.values()].sort((a, b) => a.sql.localeCompare(b.sql));
  for (const s of sorted) {
    const site = [...s.sites].sort()[0];
    const hash = createHash('sha1').update(s.sql).digest('hex').slice(0, 8);
    const seen = new Map();
    for (const [i, v] of sqlVariants(s.sql).entries()) {
      const label = `${v.op}: ${v.clause}`;
      const n = (seen.get(label) ?? 0) + 1;
      seen.set(label, n);
      if (Object.hasOwn(s.invalid, i)) continue;
      const { file, line } = located(site);
      plants.push({
        file,
        location: { start: { line, column: 1 }, end: { line, column: 1 } },
        replacement: `${label}${n > 1 ? ` (${n})` : ''} [sql ${hash}]`,
        plant: { sql: s.sql, variant: v.sql, op: v.op, clause: v.clause, sites: [...s.sites].sort() },
      });
    }
  }
  return plants;
}

export function judgePlant(run, baseline, files) {
  if (run.timedOut) return { status: 'Timeout', statusReason: `no result within ${run.limitMs} ms`, killedBy: [] };
  if (run.results === null) return { status: 'RuntimeError', statusReason: 'vitest wrote no report', killedBy: [] };
  if (!run.applied) {
    return {
      status: 'RuntimeError',
      statusReason: 'the plant never ran: no case prepared its statement, though the discovery run saw one do so',
      killedBy: [],
    };
  }
  const killedBy = [...baseline]
    .filter(
      ([id, status]) => status === 'passed' && files.has(splitTestId(id).file) && run.results.get(id) !== 'passed',
    )
    .map(([id]) => id)
    .sort();
  return { status: killedBy.length > 0 ? 'Killed' : 'Survived', killedBy };
}

export function judgeAlone(run, id) {
  if (run.timedOut) return { id, killed: true, how: 'hung' };
  if (run.results === null) return { id, error: 'vitest wrote no report' };
  const status = run.results.get(id);
  if (status === 'passed') return { id, killed: false };
  if (status === 'pending') return { id, killed: true, how: 'crashed' };
  if (status !== 'failed') return { id, error: `the case did not run alone (status ${status ?? 'missing'})` };
  return run.applied
    ? { id, killed: true, how: 'failed' }
    : { id, error: 'it failed alone without reaching the plant' };
}

export function splitVerdict(alone) {
  const error = alone.find((a) => a.error);
  if (error) return { status: 'RuntimeError', statusReason: `${error.id} alone: ${error.error}`, killedBy: [] };
  const killers = alone.filter((a) => a.killed);
  if (killers.length === 0) {
    return {
      status: 'RuntimeError',
      statusReason: 'timed out over its files, and no covering case fails or hangs alone',
      killedBy: [],
    };
  }
  const hung = killers.filter((a) => a.how !== 'failed').length;
  return {
    status: 'Killed',
    statusReason: `timed out over its files; run case by case, ${hung} hung or crashed and ${killers.length - hung} failed`,
    killedBy: killers.map((a) => a.id).sort(),
  };
}

export function buildReport({ root, plants, outcomes, baseline, area, testFiles }) {
  const files = {};
  for (const [i, p] of plants.entries()) {
    const o = outcomes[i];
    const mutant = {
      id: `sql-${i + 1}`,
      mutatorName: 'SqlClause',
      replacement: p.replacement,
      location: p.location,
      status: o.status,
      coveredBy: o.coveredBy,
      killedBy: o.killedBy,
      static: false,
      plant: p.plant,
    };
    if (o.statusReason) mutant.statusReason = o.statusReason;
    (files[p.file] ??= { language: 'sql', source: '', mutants: [] }).mutants.push(mutant);
  }
  const tests = {};
  for (const id of baseline.keys()) {
    const { file, name } = splitTestId(id);
    (tests[file] ??= { tests: [] }).tests.push({ id, name });
  }
  return {
    schemaVersion: '2',
    thresholds: { high: 80, low: 60 },
    projectRoot: slash(root),
    config: { ignoreStatic: true, testFiles: [], vitest: { related: false }, clausePlants: { area, testFiles } },
    files,
    testFiles: tests,
  };
}

function vitestEnv(extra) {
  const kept = Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST'));
  return { ...Object.fromEntries(kept), ...extra };
}

function stopTree(child) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  else child.kill('SIGKILL');
}

export function runVitest({ files, env, out, limitMs, workers, config = CONFIG, cwd }) {
  rmSync(out, { force: true });
  const args = [VITEST, 'run', '--config', config, '--reporter=json', `--outputFile=${out}`];
  if (workers) args.push(`--maxWorkers=${workers}`);
  return new Promise((done) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: vitestEnv({ ...env, PRUNE_TEST_FILES: files.join(',') }),
      stdio: 'ignore',
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stopTree(child);
    }, limitMs);
    child.on('exit', () => {
      clearTimeout(timer);
      const results = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null;
      done({ timedOut, report: results, limitMs });
    });
  });
}

export async function pool(items, concurrency, work) {
  const out = Array.from({ length: items.length });
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, lane));
  return out;
}

function parseArgs(argv) {
  const args = {
    files: null,
    area: null,
    out: null,
    plants: null,
    blockingOnly: false,
    concurrency: 6,
    limitMs: 600_000,
  };
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--blocking-only') {
      args.blockingOnly = true;
      i -= 1;
      continue;
    }
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) return null;
    if (flag === '--files') args.files = value.split(',').filter(Boolean);
    else if (flag === '--area') args.area = value.split(',').filter(Boolean);
    else if (flag === '--out') args.out = value;
    else if (flag === '--plants') args.plants = value;
    else if (flag === '--concurrency') args.concurrency = Number(value);
    else if (flag === '--limit-ms') args.limitMs = Number(value);
    else return null;
  }
  const lanes = Number.isInteger(args.concurrency) && args.concurrency > 0;
  const valid = args.files?.length && args.area?.length && args.out && lanes && args.limitMs > 0;
  return valid && (args.plants || !args.blockingOnly) ? args : null;
}

export function reusedPlants(report, blockingOnly) {
  return Object.entries(report.files).flatMap(([file, { mutants }]) =>
    mutants
      .filter((m) => !blockingOnly || BLOCKING.has(m.status))
      .map((m) => ({ file, location: m.location, replacement: m.replacement, plant: m.plant })),
  );
}

async function discover(args, root, tmp) {
  const out = join(tmp, 'discover');
  mkdirSync(out, { recursive: true });
  const env = {
    PRUNE_SQL_MODE: 'discover',
    PRUNE_SQL_ROOT: root,
    PRUNE_SQL_AREA: args.area.join(','),
    PRUNE_SQL_OUT: out,
  };
  const run = await runVitest({ files: args.files, env, out: join(tmp, 'baseline.json'), limitMs: args.limitMs });
  if (run.report === null || run.timedOut) {
    throw new Error('the discovery run over --files wrote no vitest report; run those files alone and fix them first');
  }
  const baseline = caseResults(run.report, root);
  const failing = [...baseline].filter(([, status]) => status !== 'passed');
  if (failing.length > 0) {
    throw new Error(
      `${failing.length} cases do not pass with no plant (first: ${failing[0][0]}); a plant can only be judged against a green run`,
    );
  }
  const lines = readdirSync(out).flatMap((f) => readFileSync(join(out, f), 'utf8').split('\n').filter(Boolean));
  return { baseline, statements: readDiscovery(lines) };
}

async function plantAll(args, root, tmp, plants, statements, baseline) {
  let finished = 0;
  return pool(plants, args.concurrency, async (p, i) => {
    const seen = statements.get(p.plant.sql);
    const coveredBy = seen ? [...seen.cases].filter((c) => baseline.has(c)).sort() : [];
    const files = new Set([...(seen?.cases ?? [])].map((c) => splitTestId(c).file));
    if (files.size === 0) return { status: 'NoCoverage', coveredBy, killedBy: [] };
    const plantFile = join(tmp, `plant-${i}.json`);
    writeFileSync(plantFile, JSON.stringify({ sql: p.plant.sql, variant: p.plant.variant }));
    const planted = async (runFiles, tag, only) => {
      const marker = join(tmp, `applied-${tag}`);
      rmSync(marker, { force: true });
      const env = {
        PRUNE_SQL_MODE: 'plant',
        PRUNE_SQL_ROOT: root,
        PRUNE_SQL_PLANT: plantFile,
        PRUNE_SQL_APPLIED: marker,
      };
      if (only) env.PRUNE_SQL_CASE = only;
      const out = join(tmp, `plant-${tag}.out.json`);
      const run = await runVitest({ files: runFiles, env, out, limitMs: args.limitMs, workers: 1 });
      return { ...run, applied: existsSync(marker), results: run.report && caseResults(run.report, root) };
    };
    let judged = judgePlant(await planted([...files].sort(), i), baseline, files);
    if (judged.status === 'Timeout') {
      const alone = [];
      for (const [k, id] of coveredBy.entries()) {
        alone.push(judgeAlone(await planted([splitTestId(id).file], `${i}-${k}`, id), id));
      }
      judged = splitVerdict(alone);
    }
    finished += 1;
    if (finished % 50 === 0) console.error(`clause-plants: ${finished} of ${plants.length} run`);
    return { ...judged, coveredBy: [...new Set([...coveredBy, ...judged.killedBy])].sort() };
  });
}

function summarize(plants, outcomes, invalid) {
  const count = {};
  for (const o of outcomes) count[o.status] = (count[o.status] ?? 0) + 1;
  for (const [i, o] of outcomes.entries()) {
    const p = plants[i];
    if (o.status === 'Survived') console.log(`hole  ${p.plant.sites[0]}  ${p.plant.op}: ${p.plant.clause}`);
    else if (o.status !== 'Killed') {
      console.log(
        `${o.status}  ${p.plant.sites?.[0] ?? p.file}  ${p.plant.op}: ${p.plant.clause}  (${o.statusReason ?? ''})`,
      );
    }
  }
  const statuses = Object.entries(count)
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');
  console.log(`plants ${plants.length} (${invalid} variants that do not compile left out): ${statuses}`);
  return (count.Timeout ?? 0) + (count.RuntimeError ?? 0);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error(
      'usage: node scripts/prune/clause-plants.mjs --files <test file,...> --area <src prefix,...> --out <report.json> [--plants <earlier clause report> [--blocking-only]] [--concurrency 6] [--limit-ms 600000]',
    );
    return 2;
  }
  const root = slash(process.cwd());
  const tmp = resolve(TMP);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const { baseline, statements } = await discover(args, root, tmp);
  const plants = args.plants
    ? reusedPlants(JSON.parse(readFileSync(args.plants, 'utf8')), args.blockingOnly)
    : plantsOf(statements);
  const invalid = [...statements.values()].reduce((n, s) => n + Object.keys(s.invalid).length, 0);
  const outcomes = await plantAll(args, root, tmp, plants, statements, baseline);
  const report = buildReport({ root, plants, outcomes, baseline, area: args.area, testFiles: args.files });
  writeFileSync(args.out, JSON.stringify(report));
  const blocking = summarize(plants, outcomes, invalid);
  rmSync(tmp, { recursive: true, force: true });
  return blocking === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`clause-plants: ${error.message}`);
      process.exitCode = 2;
    },
  );
}
