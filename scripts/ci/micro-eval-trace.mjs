#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripComments } from '../lib/source-text.mjs';

const CI_YML = '.github/workflows/ci.yml';
const JOB = 'micro-eval';
const CLI_BIN = 'bin/hippo.js';
const BUILD_INPUTS = ['package.json', 'tsconfig.json', 'tsconfig.benchmarks.json', 'tsconfig.extensions.json'];
const VITEST_CONFIG = 'vitest.config.ts';
const SOURCE = /\.(?:ts|mts|mjs|js)$/;
const PATH_LITERAL = /(['"`])([\w@./-]{3,200})\1/g;
const NAMES_A_FILE = /\/|\.(?:ts|mts|mjs|js|json|py)$/;
const BUILT_TEST = /\.(?:process|server)\.test\.(?:ts|mjs)$/;

export function stepsOf(ciText) {
  const lines = ciText.split('\n');
  const start = lines.findIndex((l) => l === `  ${JOB}:`);
  if (start < 0) throw new Error(`${CI_YML} has no job named ${JOB}`);
  const end = lines.findIndex((l, i) => i > start && /^ {0,2}\S/.test(l));
  const steps = [];
  for (const line of lines.slice(start + 1, end < 0 ? undefined : end)) {
    const run = /^\s+(?:- )?run: (.+)$/.exec(line)?.[1].split(/\s+/);
    if (!run) continue;
    const args = run.slice(run[0] === 'npx' ? 3 : 1).filter((a) => !a.startsWith('-'));
    if (run[0] === 'npx' && run[1] === 'vitest' && run[2] === 'run') steps.push({ kind: 'vitest', files: args });
    else if (/^python3?$/.test(run[0])) steps.push({ kind: 'python', files: args.slice(0, 1) });
  }
  return steps;
}

function resolveSpec(root, from, spec) {
  const target = spec.startsWith('.') ? posix.join(posix.dirname(from), spec) : posix.normalize(spec);
  const base = target.startsWith('dist/') ? `src/${target.slice('dist/'.length)}` : target;
  const isFile = (p) => existsSync(`${root}/${p}`) && statSync(`${root}/${p}`).isFile();
  return [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}/index.ts`].find(isFile) ?? null;
}

function loadsOf(root, file) {
  const text = stripComments(readFileSync(`${root}/${file}`, 'utf8'));
  const found = new Set();
  for (const [, , spec] of text.matchAll(PATH_LITERAL)) {
    const resolved = NAMES_A_FILE.test(spec) ? resolveSpec(root, file, spec) : null;
    if (resolved) found.add(resolved);
  }
  return found;
}

function filesUnder(root, dir) {
  return readdirSync(`${root}/${dir}`, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(root, `${dir}/${e.name}`) : [`${dir}/${e.name}`],
  );
}

function entriesOf(root, steps) {
  const entries = new Set(BUILD_INPUTS.filter((f) => existsSync(`${root}/${f}`)));
  for (const step of steps) {
    for (const file of step.files) {
      if (!existsSync(`${root}/${file}`)) throw new Error(`${JOB} runs ${file}, which is not in the checkout`);
      entries.add(file);
      if (step.kind === 'python') filesUnder(root, posix.dirname(file)).forEach((f) => entries.add(f));
      if (step.kind === 'python' || BUILT_TEST.test(file)) entries.add(CLI_BIN);
      if (step.kind === 'vitest' && existsSync(`${root}/${VITEST_CONFIG}`)) entries.add(VITEST_CONFIG);
    }
  }
  return entries;
}

export function microEvalTrace(root = '.') {
  const seen = entriesOf(root, stepsOf(readFileSync(`${root}/${CI_YML}`, 'utf8')));
  const queue = [...seen];
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    if (!SOURCE.test(next)) continue;
    for (const dep of loadsOf(root, next)) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      queue.push(dep);
    }
  }
  const files = [...seen].sort();
  const folders = [...new Set(files.map((f) => posix.dirname(f)).filter((d) => d !== '.'))].sort();
  return { files, folders };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const trace = microEvalTrace();
  console.log(process.argv.includes('--json') ? JSON.stringify(trace, null, 2) : trace.files.join('\n'));
}
