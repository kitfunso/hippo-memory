#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { caseResults, judgeAlone, pool, runVitest } from './clause-plants.mjs';
import { BLOCKING, relativeTo, splitTestId } from './report.mjs';

const CONFIG = 'scripts/prune/vitest.mutant.config.ts';
const OWN = ['mutant-setup.mjs', 'vitest.mutant.config.ts'];
const TMP = '.stryker-tmp/split-mutants';
const slash = (path) => path.replaceAll('\\', '/');

export function blockingMutants(report) {
  const names = new Map();
  const every = [];
  for (const [file, { tests }] of Object.entries(report.testFiles ?? {})) {
    const rel = relativeTo(report.projectRoot, file);
    for (const t of tests) {
      names.set(t.id, `${rel}#${t.name}`);
      every.push(`${rel}#${t.name}`);
    }
  }
  const staticPass = report.config?.ignoreStatic === false;
  const found = [];
  for (const [file, { mutants }] of Object.entries(report.files)) {
    for (const m of mutants) {
      if (!BLOCKING.has(m.status)) continue;
      const atLoad = staticPass && m.static === true;
      const covered = (m.coveredBy ?? []).map((id) => names.get(id) ?? id);
      const cases = covered.length > 0 ? covered : atLoad ? every : [];
      found.push({ file: relativeTo(report.projectRoot, file), id: m.id, atLoad, cases });
    }
  }
  return found;
}

export function orderCases(cases, preferred) {
  return [...cases.filter((c) => preferred.has(c)), ...cases.filter((c) => !preferred.has(c))];
}

export async function settle(cases, runAlone) {
  if (cases.length === 0) return null;
  for (const [k, id] of cases.entries()) {
    const verdict = await runAlone(id, k);
    if (verdict.error) return { status: 'RuntimeError', statusReason: `${id} alone: ${verdict.error}`, killedBy: [] };
    if (verdict.killed) {
      const rest = cases.length - k - 1;
      return {
        status: 'Killed',
        statusReason: `${verdict.how} alone; ${k} covering cases passed alone before it, ${rest} not run alone`,
        killedBy: [id],
      };
    }
  }
  return {
    status: 'RuntimeError',
    statusReason: `none of the ${cases.length} covering cases fails or hangs alone`,
    killedBy: [],
  };
}

export function settledReport(report, outcomes) {
  const files = {};
  for (const [file, entry] of Object.entries(report.files)) {
    const rel = relativeTo(report.projectRoot, file);
    const mutants = [];
    for (const m of entry.mutants) {
      const o = outcomes.get(`${rel}|${m.id}`);
      if (!o) continue;
      mutants.push({ ...m, status: o.status, statusReason: o.statusReason ?? '', killedBy: o.killedBy });
    }
    if (mutants.length > 0) files[file] = { ...entry, mutants };
  }
  return { ...report, files };
}

function parseArgs(argv) {
  const args = { report: null, sandbox: null, out: null, prefer: null, concurrency: 6, limitMs: 120_000 };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) return null;
    if (flag === '--report') args.report = value;
    else if (flag === '--sandbox') args.sandbox = value;
    else if (flag === '--out') args.out = value;
    else if (flag === '--prefer') args.prefer = value;
    else if (flag === '--concurrency') args.concurrency = Number(value);
    else if (flag === '--limit-ms') args.limitMs = Number(value);
    else return null;
  }
  const lanes = Number.isInteger(args.concurrency) && args.concurrency > 0;
  return args.report && args.sandbox && args.out && lanes && args.limitMs > 0 ? args : null;
}

function checkSandbox(sandbox, mutants) {
  for (const m of mutants) {
    const path = join(sandbox, m.file);
    const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
    if (!new RegExp(`stryMutAct_\\w+\\("${m.id}"\\)`).test(text)) {
      throw new Error(
        `${path} has no instrumented mutant ${m.id}; pass the sandbox the same Stryker run left (--cleanTempDir false)`,
      );
    }
  }
}

async function checkBaseline(ctx, mutants) {
  const files = [...new Set(mutants.flatMap((m) => m.cases.map((c) => splitTestId(c).file)))].sort();
  const run = await ctx.run({ files, id: 'none', tag: 'baseline' });
  if (run.results === null || run.timedOut) throw new Error('the sandbox run with no mutant wrote no vitest report');
  const failing = mutants.flatMap((m) => m.cases).filter((c) => run.results.get(c) !== 'passed');
  if (failing.length > 0) {
    throw new Error(
      `${failing.length} covering cases do not pass in the sandbox with no mutant (first: ${failing[0]})`,
    );
  }
}

function runner(args, sandbox, tmp) {
  const run = async ({ files, id, atLoad, only, tag }) => {
    const applied = join(tmp, `applied-${tag}`);
    rmSync(applied, { force: true });
    const env = { PRUNE_MUTANT_ID: id, PRUNE_ROOT: slash(sandbox), PRUNE_APPLIED: applied };
    if (atLoad) env.PRUNE_MUTANT_AT_LOAD = '1';
    if (only) env.PRUNE_CASE = only;
    const out = join(tmp, `run-${tag}.json`);
    const result = await runVitest({
      files,
      env,
      out,
      limitMs: args.limitMs,
      workers: 1,
      config: CONFIG,
      cwd: sandbox,
    });
    return { ...result, applied: existsSync(applied), results: result.report && caseResults(result.report, sandbox) };
  };
  return { run };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error(
      'usage: node scripts/prune/split-mutants.mjs --report <mutation.json> --sandbox <the sandbox that Stryker run left> --out <report.json> [--prefer <vitest json of the kept cases>] [--concurrency 6] [--limit-ms 120000]',
    );
    return 2;
  }
  const report = JSON.parse(readFileSync(args.report, 'utf8'));
  const sandbox = resolve(args.sandbox);
  const tmp = resolve(TMP);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  for (const name of OWN) copyFileSync(new URL(`./${name}`, import.meta.url), join(sandbox, 'scripts/prune', name));
  const preferred = new Set(
    args.prefer ? [...caseResults(JSON.parse(readFileSync(args.prefer, 'utf8')), report.projectRoot).keys()] : [],
  );
  const mutants = blockingMutants(report).map((m) => ({ ...m, cases: orderCases(m.cases, preferred) }));
  checkSandbox(sandbox, mutants);
  const ctx = runner(args, sandbox, tmp);
  await checkBaseline(ctx, mutants);
  const settled = await pool(mutants, args.concurrency, (m, i) =>
    settle(m.cases, async (only, k) => {
      const run = await ctx.run({
        files: [splitTestId(only).file],
        id: m.id,
        atLoad: m.atLoad,
        only,
        tag: `${i}-${k}`,
      });
      return judgeAlone(run, only);
    }),
  );
  const outcomes = new Map();
  for (const [i, m] of mutants.entries()) {
    const o = settled[i];
    const line = o ? `${o.status}  ${o.statusReason}` : 'unsettled  no covering case to run alone';
    console.log(`${m.file} mutant ${m.id}${m.atLoad ? ' (at load)' : ''}: ${line}`);
    if (o) outcomes.set(`${m.file}|${m.id}`, o);
  }
  writeFileSync(args.out, JSON.stringify(settledReport(report, outcomes)));
  rmSync(tmp, { recursive: true, force: true });
  const left = mutants.length - [...outcomes.values()].filter((o) => o.status === 'Killed').length;
  console.log(`settled ${mutants.length - left} of ${mutants.length} blocking mutants`);
  return left === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`split-mutants: ${error.message}`);
      process.exitCode = 2;
    },
  );
}
