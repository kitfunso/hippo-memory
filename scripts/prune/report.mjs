#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const slash = (path) => path.replaceAll('\\', '/');

export const BLOCKING = new Set(['Timeout', 'RuntimeError', 'CompileError']);

export function relativeTo(root, path) {
  const p = slash(path);
  const r = slash(root ?? '').replace(/\/?$/, '/');
  return r !== '/' && p.startsWith(r) ? p.slice(r.length) : p;
}

export function splitTestId(id) {
  const hash = id.indexOf('#');
  return hash < 0 ? { file: id, name: '' } : { file: id.slice(0, hash), name: id.slice(hash + 1) };
}

export function mutantKey(file, mutant) {
  const { start, end } = mutant.location;
  const at = `${file}@${start.line}:${start.column}-${end.line}:${end.column}`;
  return `${at} ${mutant.mutatorName} ${mutant.replacement ?? ''}${mutant.atLoad ? ' (at load)' : ''}`;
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

function runsAtLoad(report) {
  const { ignoreStatic, testFiles } = report.config ?? {};
  if (ignoreStatic !== true && ignoreStatic !== false) {
    throw new Error(
      `the report of ${report.projectRoot} has no config.ignoreStatic, so its static mutants cannot be told apart; use the mutation.json Stryker 10 writes`,
    );
  }
  if (!ignoreStatic && testFiles?.length) {
    throw new Error(
      `the static report of ${report.projectRoot} ran with testFiles (${testFiles.length} files), so Stryker turned each static mutant on only after its module had loaded; run it again with PRUNE_TEST_FILES and no --testFiles or -t`,
    );
  }
  if (report.config.vitest?.related !== false) {
    throw new Error(
      `the report of ${report.projectRoot} does not show vitest.related false, so a case that reaches a mutant through files the mutated one does not import may not have run; use scripts/prune/stryker.config.mjs`,
    );
  }
  return !ignoreStatic;
}

export function mergeReports(reports) {
  const testFiles = {};
  const files = {};
  const at = new Map();
  for (const report of reports) {
    const atLoad = runsAtLoad(report);
    const ids = caseIds(report, testFiles);
    const rename = (list) => list?.map((id) => ids.get(id) ?? id);
    for (const [file, { mutants }] of Object.entries(report.files)) {
      const rel = relativeTo(report.projectRoot, file);
      const list = (files[rel] ??= { mutants: [] }).mutants;
      for (const m of mutants) {
        const next = {
          ...m,
          atLoad: atLoad && m.static === true,
          coveredBy: rename(m.coveredBy),
          killedBy: rename(m.killedBy),
        };
        const key = mutantKey(rel, next);
        const prior = at.get(key);
        if (prior !== undefined && list[prior].status !== 'Ignored' && !BLOCKING.has(list[prior].status)) continue;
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
      if (!m.static) continue;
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
