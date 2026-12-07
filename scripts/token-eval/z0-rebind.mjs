#!/usr/bin/env node

import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomic } from './atomic-write.mjs';
import { linesOf, parseFlags, runCommand, runMain } from './free-cli.mjs';
import { sha256 } from './z0-blind.mjs';
import { readVoids } from './z0-filters.mjs';
import { resolvedOf } from './z0-records.mjs';

const USAGE = 'usage: z0-rebind.mjs --folder DIR';
const SPEC = { values: ['--folder'], required: ['--folder'] };

const stable = (v) => {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v !== null && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
};

function parseLines(file) {
  return linesOf(fs.readFileSync(file, 'utf8')).map((l, i) => {
    try {
      return JSON.parse(l);
    } catch (e) {
      throw new Error(`${file} line ${i + 1}: not JSON (${e.message})`);
    }
  });
}

export function sameOutsideFinal(before, after) {
  if (!Array.isArray(before.lessons) || !Array.isArray(after.lessons) || before.lessons.length !== after.lessons.length) return false;
  if (before.lessons.length === 0) return stable(before) === stable(after);
  const blank = (r) => ({ ...r, resolved: null, lessons: r.lessons.map((l, i) => (i === 0 ? { ...l, final: null } : l)) });
  return stable(blank(before)) === stable(blank(after));
}

export function rebind(folder) {
  const dir = path.resolve(folder);
  const [runs, regraded, offPin, out] = [path.join(dir, 'run', 'runs.jsonl'), path.join(dir, 'run', 'runs.regraded.jsonl'), path.join(dir, 'off-pin.json'), path.join(dir, 'off-pin.regraded.json')];
  for (const f of [runs, regraded, offPin]) if (!fs.existsSync(f)) throw new Error(`${f} is missing`);
  const voids = readVoids(offPin, { runHashes: [sha256(runs)] });
  const [a, b] = [parseLines(runs), parseLines(regraded)];
  if (a.length !== b.length) throw new Error(`${regraded}: ${b.length} lines, runs.jsonl has ${a.length}`);
  a.forEach((x, i) => {
    if (!sameOutsideFinal(x, b[i])) throw new Error(`${regraded} line ${i + 1} differs from runs.jsonl outside lessons[0].final and resolved`);
    if (b[i].resolved !== resolvedOf(b[i])) throw new Error(`${regraded} line ${i + 1}: resolved is not resolvedOf()`);
  });
  const body = JSON.parse(fs.readFileSync(offPin, 'utf8'));
  const entry = { dir: body.runs[0]?.dir ?? path.dirname(runs), file: 'runs.regraded.jsonl', sha256: sha256(regraded) };
  writeFileAtomic(out, `${JSON.stringify({ ...body, runs: [entry] }, null, 2)}\n`);
  return { file: out, lines: b.length, voids: voids.length };
}

export function runCli(argv, cwd = process.cwd()) {
  return runCommand(() => {
    const args = parseFlags(argv, SPEC, USAGE);
    const done = rebind(path.resolve(cwd, args.folder));
    return `rebound ${done.lines} lines, ${done.voids} voids: ${done.file}\n`;
  });
}

runMain(import.meta.url, runCli);
