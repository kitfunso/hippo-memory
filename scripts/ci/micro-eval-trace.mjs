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
const BLOCK_SCALAR = /^[|>][+-]?\d?\s*$/;
const NO_TRACE_NEEDED = /^(?:npm ci|npm install\b.*|npm run build)$/;
const ENV_ASSIGNMENT = /^[A-Za-z_]\w*=\S*$/;

function runBodies(lines) {
  const bodies = [];
  lines.forEach((line, at) => {
    const run = /^(\s*(?:- )?)run:\s*(.*)$/.exec(line);
    if (!run) return;
    if (!BLOCK_SCALAR.test(run[2])) return void bodies.push(run[2]);
    const body = [];
    for (let next = at + 1; next < lines.length; next++) {
      if (lines[next].trim() && lines[next].search(/\S/) <= run[1].length) break;
      body.push(lines[next]);
    }
    bodies.push(body.join('\n'));
  });
  return bodies;
}

function commandsOf(body) {
  return body
    .replace(/\\\r?\n/g, ' ')
    .split(/\n|&&|\|\||;|\|/)
    .map((c) => c.trim())
    .filter((c) => c && !c.startsWith('#'));
}

function stepOf(command) {
  const words = command.split(/\s+/);
  while (ENV_ASSIGNMENT.test(words[0])) words.shift();
  const args = (from) => words.slice(from).filter((w) => !w.startsWith('-'));
  if (words[0] === 'npx' && words[1] === 'vitest' && words[2] === 'run') {
    return { kind: 'vitest', files: args(3), command };
  }
  if (/^python3?$/.test(words[0])) return { kind: 'python', files: args(1).slice(0, 1), command };
  if (words[0] === 'node') return { kind: 'node', files: args(1).slice(0, 1), command };
  return NO_TRACE_NEEDED.test(words.join(' ')) ? null : { kind: 'untraced', files: [], command };
}

export function stepsOf(ciText) {
  const lines = ciText.split(/\r?\n/);
  const start = lines.findIndex((l) => l === `  ${JOB}:`);
  if (start < 0) throw new Error(`${CI_YML} has no job named ${JOB}`);
  const end = lines.findIndex((l, i) => i > start && /^ {0,2}\S/.test(l));
  const job = lines.slice(start + 1, end < 0 ? undefined : end);
  return runBodies(job).flatMap(commandsOf).map(stepOf).filter(Boolean);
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
  const untraced = [];
  const isFile = (p) => existsSync(`${root}/${p}`) && statSync(`${root}/${p}`).isFile();
  for (const step of steps) {
    const files = step.files.filter(isFile);
    if (step.kind === 'untraced' || files.length < step.files.length || (!files.length && step.kind !== 'node')) {
      untraced.push(step.command);
    }
    for (const file of files) {
      entries.add(file);
      if (step.kind === 'python') filesUnder(root, posix.dirname(file)).forEach((f) => entries.add(f));
      if (step.kind === 'python' || BUILT_TEST.test(file)) entries.add(CLI_BIN);
      if (step.kind === 'vitest' && existsSync(`${root}/${VITEST_CONFIG}`)) entries.add(VITEST_CONFIG);
    }
  }
  return { entries, untraced };
}

export function microEvalTrace(root = '.') {
  const { entries: seen, untraced } = entriesOf(root, stepsOf(readFileSync(`${root}/${CI_YML}`, 'utf8')));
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
  return { files, folders, untraced };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const trace = microEvalTrace();
  console.log(process.argv.includes('--json') ? JSON.stringify(trace, null, 2) : trace.files.join('\n'));
}
