#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { BLOCKING, mergeReports, mutantKey, relativeTo } from './report.mjs';

const MISSED = new Set(['Survived', 'NoCoverage']);

function statuses(report) {
  const out = new Map();
  for (const [file, { mutants }] of Object.entries(report.files)) {
    const rel = relativeTo(report.projectRoot, file);
    for (const m of mutants) out.set(mutantKey(rel, m), m.status);
  }
  return out;
}

export function lostMutants(before, after) {
  const was = statuses(before);
  const now = statuses(after);
  const moves = {};
  const lost = [];
  const unverified = [];
  for (const [key, from] of was) {
    const to = now.get(key) ?? 'missing';
    moves[`${from} -> ${to}`] = (moves[`${from} -> ${to}`] ?? 0) + 1;
    if (to === 'Killed' || (from !== 'Killed' && !BLOCKING.has(from))) continue;
    if (from === 'Killed' && MISSED.has(to)) lost.push({ key, from, to });
    else unverified.push({ key, from, to });
  }
  return { moves, lost, unverified };
}

function main() {
  const [before, after] = process.argv.slice(2);
  if (!before || !after) {
    console.error(
      'usage: node scripts/prune/lost.mjs <mutation.json before the cut>[,<more>] <mutation.json after the cut>[,<more>]',
    );
    return 2;
  }
  const read = (paths) => mergeReports(paths.split(',').map((path) => JSON.parse(readFileSync(path, 'utf8'))));
  const { moves, lost, unverified } = lostMutants(read(before), read(after));
  for (const [move, n] of Object.entries(moves).sort()) console.log(`${String(n).padStart(7)}  ${move}`);
  for (const l of lost) console.log(`lost ${l.from} -> ${l.to}  ${l.key}`);
  for (const u of unverified) console.log(`unverified ${u.from} -> ${u.to}  ${u.key}`);
  console.log(
    `lost ${lost.length}, unverified ${unverified.length} (caught or timed out or crashed before, and not caught after: rerun each with no timeout or crash, or add the after run that covers it)`,
  );
  return lost.length === 0 && unverified.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
