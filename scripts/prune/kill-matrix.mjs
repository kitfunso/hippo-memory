#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BLOCKING, mergeReports, mutantKey, relativeTo, splitTestId } from './report.mjs';

const OWNER_FILES = { plants: 'tests/property/plants/index.json', catalogue: 'tests/invariants/catalogue.json' };
const IMPORT_SPEC = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;

const caseKey = (file, name) => `${file}#${name}`;

function importsArea(testFile, source, inArea) {
  for (const [, spec] of (source ?? '').matchAll(IMPORT_SPEC)) {
    if (!spec.startsWith('.')) continue;
    const target = posix.normalize(posix.join(posix.dirname(testFile), spec)).replace(/\.(?:m?js|ts)$/, '');
    if (inArea(`${target}.ts`) || inArea(`${target}/index.ts`)) return true;
  }
  return false;
}

export function readCaseTimes(report, root) {
  const times = {};
  const seen = new Set();
  const duplicates = new Set();
  for (const file of report.testResults ?? []) {
    const rel = relativeTo(root, file.name);
    for (const a of file.assertionResults ?? []) {
      const key = caseKey(rel, [...a.ancestorTitles, a.title].join(' > '));
      if (seen.has(key)) duplicates.add(key);
      seen.add(key);
      times[key] = (times[key] ?? 0) + (a.duration ?? 0);
    }
  }
  return { times, duplicates: [...duplicates] };
}

function readCases(report, inArea) {
  const byId = new Map();
  for (const [file, { tests, source }] of Object.entries(report.testFiles ?? {})) {
    const rel = relativeTo(report.projectRoot, file);
    const direct = importsArea(rel, source, inArea);
    for (const t of tests) {
      byId.set(t.id, { key: caseKey(rel, t.name), file: rel, direct, kills: new Set(), covers: 0 });
    }
  }
  return byId;
}

function tally(report, byId) {
  const status = {};
  const killed = new Map();
  const blocking = [];
  for (const [file, { mutants }] of Object.entries(report.files)) {
    for (const m of mutants) {
      status[m.status] = (status[m.status] ?? 0) + 1;
      const id = mutantKey(relativeTo(report.projectRoot, file), m);
      const tests = new Set([...(m.coveredBy ?? []), ...(m.killedBy ?? [])]);
      const covering = [...tests].map((t) => byId.get(t)).filter((c) => c !== undefined);
      for (const c of covering) c.covers += 1;
      if (BLOCKING.has(m.status) && covering.length > 0) {
        blocking.push({ key: id, status: m.status, reason: m.statusReason ?? '' });
      }
      if (m.status !== 'Killed') continue;
      const by = (m.killedBy ?? []).filter((t) => byId.has(t));
      killed.set(id, by.length);
      for (const t of by) byId.get(t).kills.add(id);
    }
  }
  return { status, killed, blocking };
}

function ruleKeeps(key, rule) {
  if (!rule.includes('#')) return key.startsWith(rule);
  const want = splitTestId(rule);
  const got = splitTestId(key);
  return got.file === want.file && (got.name === want.name || got.name.endsWith(` > ${want.name}`));
}

export function ownerRules({ plants = [], catalogue = [] }) {
  const fromPlants = plants.map((p) => `${p.owner}#${p.assertion}`);
  const fromProofs = catalogue
    .map((invariant) => invariant.proof)
    .filter(Boolean)
    .map((proof) => {
      const at = proof.indexOf(' > ');
      return at < 0 ? proof : `${proof.slice(0, at)}#${proof.slice(at + 3)}`;
    });
  return [...new Set([...fromPlants, ...fromProofs])];
}

function forcedReason(c, { keep, owners, duplicates }) {
  if (c.covers === 0) return 'no-area-coverage';
  if (owners.some((rule) => ruleKeeps(c.key, rule))) return 'owner';
  if (duplicates.has(c.key)) return 'duplicate-name';
  if (keep.some((rule) => ruleKeeps(c.key, rule))) return 'rule';
  return null;
}

function cover(cases, killed) {
  const uncovered = new Set(killed.keys());
  for (const c of cases) if (c.reason) for (const m of c.kills) uncovered.delete(m);
  const open = cases.filter((c) => !c.reason && c.kills.size > 0);
  const picks = [];
  while (uncovered.size > 0) {
    let best = null;
    let bestGain = 0;
    for (const c of open) {
      let gain = 0;
      for (const m of c.kills) if (uncovered.has(m)) gain += 1;
      const better =
        gain > bestGain ||
        (gain === bestGain && gain > 0 && (c.ms < best.ms || (c.ms === best.ms && c.key < best.key)));
      if (better) [best, bestGain] = [c, gain];
    }
    if (!best) break;
    best.reason = 'cover';
    picks.push(best);
    for (const m of best.kills) uncovered.delete(m);
  }
  dropRedundantPicks(cases, picks);
  return uncovered.size;
}

function dropRedundantPicks(cases, picks) {
  const keepers = new Map();
  for (const c of cases) if (c.reason) for (const m of c.kills) keepers.set(m, (keepers.get(m) ?? 0) + 1);
  for (const pick of picks) {
    if (![...pick.kills].every((m) => keepers.get(m) > 1)) continue;
    pick.reason = null;
    for (const m of pick.kills) keepers.set(m, keepers.get(m) - 1);
  }
}

function keepOnePerFile(cases) {
  const byFile = Map.groupBy(cases, (c) => c.file);
  for (const group of byFile.values()) {
    if (group.some((c) => c.reason)) continue;
    const [owner] = group.toSorted((a, b) => b.kills.size - a.kills.size || a.ms - b.ms || a.key.localeCompare(b.key));
    owner.reason = 'last-in-file';
  }
}

export function killMatrix(report, { times, duplicates = [], keep = [], owners = [], area = null }) {
  const mutated = new Set(Object.keys(report.files).map((f) => relativeTo(report.projectRoot, f)));
  const inArea = (f) => mutated.has(f) && (area === null || f.startsWith(area));
  const byId = readCases(report, inArea);
  const unmatched = [...byId.values()].filter((c) => !Object.hasOwn(times, c.key)).map((c) => c.key);
  if (unmatched.length > 0) {
    throw new Error(
      `${unmatched.length} cases of the mutation report are not in the vitest report, so their run times and duplicate names are unknown (first: ${unmatched[0]}); pass --times the JSON report of a vitest run over the same test files`,
    );
  }
  for (const c of byId.values()) Object.assign(c, { ms: times[c.key], reason: null });
  const { status, killed, blocking } = tally(report, byId);
  const rules = { keep, owners, duplicates: new Set(duplicates) };
  const cases = [...byId.values()];
  for (const c of cases) c.reason = forcedReason(c, rules);
  const uncovered = cover(cases, killed);
  keepOnePerFile(cases);
  const rows = cases
    .map((c) => ({
      key: c.key,
      kills: c.kills.size,
      unique: [...c.kills].filter((m) => killed.get(m) === 1).length,
      covers: c.covers,
      ms: Math.round(c.ms),
      direct: c.direct,
      keep: c.reason !== null,
      reason: c.reason ?? 'redundant',
      killIds: [...c.kills],
    }))
    .sort((a, b) => b.unique - a.unique || b.kills - a.kills || a.key.localeCompare(b.key));
  return { status, killed: killed.size, uncovered, blocking, cases: rows };
}

function parseArgs(argv) {
  const args = { reports: [], times: null, keep: [], area: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === '--json') args.json = true;
    else if (flag === '--report' && value) args.reports.push(argv[++i]);
    else if (flag === '--times' && value) args.times = argv[++i];
    else if (flag === '--area' && value) args.area = argv[++i];
    else if (flag === '--keep' && value) args.keep.push(argv[++i]);
    else return null;
  }
  return args.reports.length > 0 && args.times ? args : null;
}

function format({ status, killed, uncovered, blocking, cases }) {
  const scoped = cases.filter((c) => c.reason !== 'no-area-coverage');
  const cut = scoped.filter((c) => !c.keep);
  const head = `${'kills'.padStart(6)}${'unique'.padStart(7)}${'ms'.padStart(8)} ${'via'.padEnd(6)} ${'decision'.padEnd(18)} case`;
  const lines = scoped.map(
    (c) =>
      `${String(c.kills).padStart(6)}${String(c.unique).padStart(7)}${String(c.ms).padStart(8)} ${(c.direct ? 'direct' : 'other').padEnd(6)} ${(c.keep ? `keep:${c.reason}` : 'cut').padEnd(18)} ${c.key}`,
  );
  const summary = [
    `mutants ${Object.entries(status)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ')}`,
    `killed mutants ${killed}, left uncovered by kept cases ${uncovered}`,
    `cases ${cases.length}, covering the area ${scoped.length}, kept ${scoped.length - cut.length}, cut ${cut.length}`,
  ];
  const blocked = blocking.map((b) => `blocked ${b.status}  ${b.key}${b.reason ? `  (${b.reason})` : ''}`);
  if (blocking.length > 0) {
    summary.push(
      `no cut is authorized: ${blocking.length} covered mutants have no definite status (Timeout, RuntimeError or CompileError); rerun them and pass the rerun report after the others`,
    );
  }
  return [head, ...lines, ...blocked, ...summary].join('\n');
}

function readOwnerFiles() {
  const read = (path) => {
    if (!existsSync(path)) throw new Error(`${path} is missing; run the kill matrix from the repository root`);
    return JSON.parse(readFileSync(path, 'utf8'));
  };
  return { plants: read(OWNER_FILES.plants), catalogue: read(OWNER_FILES.catalogue) };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error(
      'usage: node scripts/prune/kill-matrix.mjs --report <mutation.json>... --times <vitest.json> [--area <path prefix>] [--keep <file prefix | file#case title>]... [--json]',
    );
    return 2;
  }
  const report = mergeReports(args.reports.map((path) => JSON.parse(readFileSync(path, 'utf8'))));
  const timing = readCaseTimes(JSON.parse(readFileSync(args.times, 'utf8')), report.projectRoot);
  const owners = ownerRules(readOwnerFiles());
  const result = killMatrix(report, { ...timing, keep: args.keep, owners, area: args.area });
  const out = args.json ? JSON.stringify(result) : format(result);
  process.stdout.write(`${out}\n`);
  return result.uncovered === 0 && result.blocking.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
