#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const slash = (path) => path.replaceAll('\\', '/');

export function secondsPerFileRun(report) {
  const fileOf = new Map();
  for (const [file, { tests }] of Object.entries(report.testFiles ?? {})) for (const t of tests) fileOf.set(t.id, file);
  let ms = 0;
  let runs = 0;
  for (const { mutants } of Object.values(report.files)) {
    for (const m of mutants) {
      if (!m.duration) continue;
      ms += m.duration;
      runs += new Set((m.coveredBy ?? []).map((id) => fileOf.get(id))).size;
    }
  }
  return runs === 0 ? 0 : ms / 1000 / runs;
}

export function folderOf(file) {
  const rel = slash(file).replace(/^.*?(?=src\/)/, '');
  const parts = rel.split('/');
  return parts.slice(0, Math.min(parts.length, rel.startsWith('src/store/sqlite/') ? 4 : 3)).join('/');
}

export function forecast(plan, { perFileSeconds, concurrency }) {
  const folders = new Map();
  for (const m of plan) {
    const key = folderOf(m.file);
    const f = folders.get(key) ?? { folder: key, mutants: 0, run: 0, fileRuns: 0, testFiles: new Set() };
    folders.set(key, f);
    f.mutants += 1;
    if (m.status || m.tests.length === 0) continue;
    const files = new Set(m.tests.map((t) => t.slice(0, t.lastIndexOf('#'))));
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
  const perFileSeconds = secondsPerFileRun(JSON.parse(readFileSync(samplePath, 'utf8')));
  const result = forecast(JSON.parse(readFileSync(planPath, 'utf8')), { perFileSeconds, concurrency: Number(conc) });
  const line = (r) =>
    `${r.folder.padEnd(36)}${String(r.mutants).padStart(7)}${String(r.run).padStart(7)}${String(r.testFiles).padStart(6)}${r.hours.toFixed(2).padStart(8)}`;
  console.log(
    `${'folder'.padEnd(36)}${'mutants'.padStart(7)}${'run'.padStart(7)}${'files'.padStart(6)}${'hours'.padStart(8)}`,
  );
  for (const r of result.rows) console.log(line(r));
  console.log(line({ folder: 'total', testFiles: '', ...result.total }));
  console.log(`${perFileSeconds.toFixed(3)} s per covering test file run, concurrency ${result.concurrency}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
