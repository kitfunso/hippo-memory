#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { splitTestId } from './report.mjs';

const filesOf = (tests) => new Set(tests.map((t) => splitTestId(t).file));

export function secondsPerFileRun(report) {
  const fileOf = new Map();
  for (const [file, { tests }] of Object.entries(report.testFiles ?? {})) for (const t of tests) fileOf.set(t.id, file);
  const everyFile = new Set(Object.keys(report.testFiles ?? {}));
  const atLoad = report.config?.ignoreStatic === false;
  let ms = 0;
  let runs = 0;
  for (const { mutants } of Object.values(report.files)) {
    for (const m of mutants) {
      const covered = (m.coveredBy ?? []).map((id) => fileOf.get(id)).filter((f) => f !== undefined);
      const files = atLoad && m.static ? everyFile : new Set(covered);
      if (!m.duration || files.size === 0) continue;
      ms += m.duration;
      runs += files.size;
    }
  }
  if (runs === 0) {
    throw new Error(
      'the sample has no timed mutant with a known test file: no run-time mutant with per-test coverage and no load-time one; sample a Stryker 10 report of scripts/prune/stryker.config.mjs or stryker.static.config.mjs',
    );
  }
  return ms / 1000 / runs;
}

export function folderOf(file) {
  const parts = file.split('/');
  return parts.slice(0, Math.min(parts.length, file.startsWith('src/store/sqlite/') ? 4 : 3)).join('/');
}

export function forecast(plan, { perFileSeconds, concurrency }) {
  if (!Number.isFinite(concurrency) || concurrency <= 0) {
    throw new Error(`concurrency must be a number over 0, got ${concurrency}`);
  }
  const everyFile = filesOf(plan.allTests);
  const folders = new Map();
  for (const m of plan.mutants) {
    const key = folderOf(m.file);
    const f = folders.get(key) ?? { folder: key, mutants: 0, run: 0, fileRuns: 0, testFiles: new Set() };
    folders.set(key, f);
    f.mutants += 1;
    if (m.status) continue;
    const files = m.tests === null ? everyFile : filesOf(m.tests);
    if (files.size === 0) continue;
    f.run += 1;
    f.fileRuns += files.size;
    for (const file of files) f.testFiles.add(file);
  }
  const hours = (fileRuns) => (fileRuns * perFileSeconds) / concurrency / 3600;
  const rows = [...folders.values()]
    .map((f) => ({
      folder: f.folder,
      mutants: f.mutants,
      run: f.run,
      testFiles: f.testFiles.size,
      hours: hours(f.fileRuns),
    }))
    .sort((a, b) => a.hours - b.hours);
  const total = rows.reduce(
    (a, r) => ({ mutants: a.mutants + r.mutants, run: a.run + r.run, hours: a.hours + r.hours }),
    {
      mutants: 0,
      run: 0,
      hours: 0,
    },
  );
  return { perFileSeconds, concurrency, total, rows };
}

function main() {
  const [planPath, samplePath, conc = '6'] = process.argv.slice(2);
  if (!planPath || !samplePath) {
    console.error('usage: node scripts/prune/forecast.mjs <plan.json> <sample mutation.json> [concurrency]');
    return 2;
  }
  let result;
  try {
    const perFileSeconds = secondsPerFileRun(JSON.parse(readFileSync(samplePath, 'utf8')));
    result = forecast(JSON.parse(readFileSync(planPath, 'utf8')), { perFileSeconds, concurrency: Number(conc) });
  } catch (error) {
    console.error(`forecast: ${error.message}`);
    return 2;
  }
  const line = (r) =>
    `${r.folder.padEnd(36)}${String(r.mutants).padStart(7)}${String(r.run).padStart(7)}${String(r.testFiles).padStart(6)}${r.hours.toFixed(2).padStart(8)}`;
  console.log(
    `${'folder'.padEnd(36)}${'mutants'.padStart(7)}${'run'.padStart(7)}${'files'.padStart(6)}${'hours'.padStart(8)}`,
  );
  for (const r of result.rows) console.log(line(r));
  console.log(line({ folder: 'total', testFiles: '', ...result.total }));
  console.log(`${result.perFileSeconds.toFixed(3)} s per covering test file run, concurrency ${result.concurrency}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
