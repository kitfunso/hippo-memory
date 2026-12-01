#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DETECTED = new Set(['Killed', 'Timeout', 'RuntimeError', 'CompileError']);
const MISSED = new Set(['Survived', 'NoCoverage']);

const slash = (path) => path.replaceAll('\\', '/');

function statuses(report) {
  const root = slash(report.projectRoot ?? '').replace(/\/?$/, '/');
  const out = new Map();
  for (const [file, { mutants }] of Object.entries(report.files)) {
    const rel = slash(file).startsWith(root) ? slash(file).slice(root.length) : slash(file);
    for (const m of mutants) {
      const { start, end } = m.location;
      const key = `${rel}@${start.line}:${start.column}-${end.line}:${end.column} ${m.mutatorName} ${m.replacement ?? ''}`;
      out.set(key, m.status);
    }
  }
  return out;
}

export function lostMutants(before, after) {
  const was = statuses(before);
  const now = statuses(after);
  const moves = {};
  const lost = [];
  const missing = [];
  for (const [key, from] of was) {
    const to = now.get(key);
    if (to === undefined) {
      if (DETECTED.has(from)) missing.push(key);
      continue;
    }
    moves[`${from} -> ${to}`] = (moves[`${from} -> ${to}`] ?? 0) + 1;
    if (DETECTED.has(from) && MISSED.has(to)) lost.push({ key, from, to });
  }
  return { moves, lost, missing };
}

function main() {
  const [before, after] = process.argv.slice(2);
  if (!before || !after) {
    console.error('usage: node scripts/prune/lost.mjs <mutation.json before the cut> <mutation.json after the cut>');
    return 2;
  }
  const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
  const { moves, lost, missing } = lostMutants(read(before), read(after));
  for (const [move, n] of Object.entries(moves).sort()) console.log(`${String(n).padStart(7)}  ${move}`);
  for (const l of lost) console.log(`lost ${l.from} -> ${l.to}  ${l.key}`);
  for (const key of missing) console.log(`missing from the second report  ${key}`);
  console.log(`lost ${lost.length}, missing ${missing.length}`);
  return lost.length === 0 && missing.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
