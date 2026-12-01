#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const slash = (path) => path.replaceAll('\\', '/');

export function relativeTo(root, path) {
  const p = slash(path);
  const r = slash(root ?? '').replace(/\/?$/, '/');
  return r !== '/' && p.startsWith(r) ? p.slice(r.length) : p;
}

export function mutantKey(file, mutant) {
  const { start, end } = mutant.location;
  return `${file}@${start.line}:${start.column}-${end.line}:${end.column} ${mutant.mutatorName} ${mutant.replacement ?? ''}`;
}

function caseIds(report, testFiles) {
  const ids = new Map();
  for (const [file, { tests, source }] of Object.entries(report.testFiles ?? {})) {
    const rel = relativeTo(report.projectRoot, file);
    const entry = (testFiles[rel] ??= { source, tests: [] });
    for (const t of tests) {
      const id = `${rel}#${t.name}`;
      ids.set(t.id, id);
      if (!entry.tests.some((known) => known.id === id)) entry.tests.push({ id, name: t.name });
    }
  }
  return ids;
}

export function mergeReports(reports) {
  const testFiles = {};
  const files = {};
  const at = new Map();
  for (const report of reports) {
    const ids = caseIds(report, testFiles);
    const rename = (list) => list?.map((id) => ids.get(id) ?? id);
    for (const [file, { mutants }] of Object.entries(report.files)) {
      const rel = relativeTo(report.projectRoot, file);
      const list = (files[rel] ??= { mutants: [] }).mutants;
      for (const m of mutants) {
        const key = mutantKey(rel, m);
        const prior = at.get(key);
        if (prior !== undefined && list[prior].status !== 'Ignored') continue;
        const next = { ...m, coveredBy: rename(m.coveredBy), killedBy: rename(m.killedBy) };
        if (prior === undefined) at.set(key, list.push(next) - 1);
        else list[prior] = next;
      }
    }
  }
  return { projectRoot: reports[0]?.projectRoot, files, testFiles };
}

export function staticLines(report, prefixes) {
  const lines = new Map();
  for (const [file, { mutants }] of Object.entries(report.files)) {
    const rel = relativeTo(report.projectRoot, file);
    if (!prefixes.some((prefix) => rel.startsWith(prefix))) continue;
    for (const m of mutants) {
      if (m.status !== 'Ignored' || !m.static) continue;
      const spans = lines.get(rel) ?? [];
      lines.set(rel, [...spans, [m.location.start.line, m.location.end.line]]);
    }
  }
  return [...lines].sort().flatMap(([file, spans]) => joined(spans).map(([from, to]) => `${file}:${from}-${to}`));
}

function joined(spans) {
  const out = [];
  for (const [from, to] of spans.toSorted((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = out.at(-1);
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

function main() {
  const [command, path, ...prefixes] = process.argv.slice(2);
  if (command !== 'static-lines' || !path || prefixes.length === 0) {
    console.error('usage: node scripts/prune/report.mjs static-lines <mutation.json> <path prefix>...');
    return 2;
  }
  for (const range of staticLines(JSON.parse(readFileSync(path, 'utf8')), prefixes)) console.log(range);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
