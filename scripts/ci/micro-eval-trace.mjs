#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { parse } from 'yaml';

const CI_YML = '.github/workflows/ci.yml';
const JOB = 'micro-eval';
const CLI_BIN = 'bin/hippo.js';
const BUILD_INPUTS = ['package.json', 'tsconfig.json', 'tsconfig.benchmarks.json', 'tsconfig.extensions.json'];
const VITEST_CONFIG = 'vitest.config.ts';
const SOURCE = /\.(?:ts|mts|mjs|js)$/;
const PATH_TEXT = /^[\w@./-]{3,200}$/;
const NAMES_A_FILE = /\/|\.(?:ts|mts|mjs|js|json|py)$/;
const BUILT_TEST = /\.(?:process|server)\.test\.(?:ts|mjs)$/;
const NO_TRACE_NEEDED = /^(?:npm ci|npm install\b.*|npm run build)$/;
const ENV_ASSIGNMENT = /^[A-Za-z_]\w*=\S*$/;

const flags = (files, values) => ({ files: new Set(files), values: new Set(values) });
const NODE_FLAGS = flags(
  ['--import', '--require', '-r', '--loader', '--experimental-loader', '--env-file'],
  ['--conditions', '-C', '--input-type', '--eval', '-e', '--print', '-p', '--title'],
);
const VITEST_FLAGS = flags(
  ['--config', '-c'],
  ['--reporter', '--project', '--shard', '--root', '-r', '--pool', '--environment', '--outputFile', '--dir', '--mode'],
);
const PYTHON_FLAGS = flags([], ['-W', '-X']);

function commandsOf(body) {
  return body
    .replace(/\\\r?\n/g, ' ')
    .split(/\n|&&|\|\||;|\|/)
    .map((c) => c.trim())
    .filter((c) => c && !c.startsWith('#'));
}

function argsOf(words, from, known) {
  const positional = [];
  const named = [];
  for (let i = from; i < words.length; i++) {
    const word = words[i];
    if (!word.startsWith('-')) {
      positional.push(word);
      continue;
    }
    const equals = word.indexOf('=');
    const name = equals > 0 ? word.slice(0, equals) : word;
    const hasFile = known.files.has(name);
    if (!hasFile && !known.values.has(name)) continue;
    const value = equals > 0 ? word.slice(equals + 1) : words[++i];
    if (hasFile && value !== undefined) named.push(value);
  }
  return { positional, named };
}

function stepOf(command, dir) {
  const words = command.split(/\s+/);
  while (ENV_ASSIGNMENT.test(words[0])) words.shift();
  const here = (list) => list.map((w) => (w.startsWith('/') ? posix.normalize(w) : posix.join(dir, w)));
  if (words[0] === 'npx' && words[1] === 'vitest' && words[2] === 'run') {
    const { positional, named } = argsOf(words, 3, VITEST_FLAGS);
    return { kind: 'vitest', files: here([...named, ...positional]), command };
  }
  if (/^python3?$/.test(words[0])) {
    const { positional } = argsOf(words, 1, PYTHON_FLAGS);
    return { kind: 'python', files: here(positional.slice(0, 1)), command };
  }
  if (words[0] === 'node') {
    const { positional, named } = argsOf(words, 1, NODE_FLAGS);
    return { kind: 'node', files: here([...named, ...positional.slice(0, 1)]), command };
  }
  return NO_TRACE_NEEDED.test(words.join(' ')) ? null : { kind: 'untraced', files: [], command };
}

export function stepsOf(ciText) {
  const job = parse(ciText)?.jobs?.[JOB];
  if (!job) throw new Error(`${CI_YML} has no job named ${JOB}`);
  const inherited = job.defaults?.run?.['working-directory'];
  return (job.steps ?? [])
    .filter((step) => step.run !== undefined)
    .flatMap((step) => {
      const dir = String(step['working-directory'] ?? inherited ?? '.');
      return commandsOf(String(step.run)).map((command) => stepOf(command, dir));
    })
    .filter(Boolean);
}

function resolveSpec(root, from, spec, dist) {
  const target = spec.startsWith('.') ? posix.join(posix.dirname(from), spec) : posix.normalize(spec);
  if (target.startsWith('dist/') && !dist) return null;
  const base = target.startsWith('dist/') ? `src/${target.slice('dist/'.length)}` : target;
  const isFile = (p) => statSync(`${root}/${p}`, { throwIfNoEntry: false })?.isFile() === true;
  return [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}/index.ts`].find(isFile) ?? null;
}

function stringsOf(file, text) {
  const found = [];
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) found.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest));
  return found;
}

function loadsOf(root, file, dist, known) {
  const found = new Set();
  const dir = posix.dirname(file);
  for (const spec of stringsOf(file, readFileSync(`${root}/${file}`, 'utf8'))) {
    if (!PATH_TEXT.test(spec) || !NAMES_A_FILE.test(spec)) continue;
    const key = `${dir}\0${spec}`;
    if (!known.has(key)) known.set(key, resolveSpec(root, file, spec, dist));
    const resolved = known.get(key);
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
    if (step.kind === 'untraced' || files.length < step.files.length || !files.length) {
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

export function closureOf(root, entries, { dist = true, into = () => true } = {}) {
  const seen = new Set(entries);
  const queue = [...seen];
  const known = new Map();
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    if (!SOURCE.test(next) || !into(next)) continue;
    for (const dep of loadsOf(root, next, dist, known)) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      queue.push(dep);
    }
  }
  return [...seen].sort();
}

export function microEvalTrace(root = '.') {
  const { entries, untraced } = entriesOf(root, stepsOf(readFileSync(`${root}/${CI_YML}`, 'utf8')));
  const files = closureOf(root, entries);
  const folders = [...new Set(files.map((f) => posix.dirname(f)).filter((d) => d !== '.'))].sort();
  return { files, folders, untraced };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const trace = microEvalTrace();
  console.log(process.argv.includes('--json') ? JSON.stringify(trace, null, 2) : trace.files.join('\n'));
}
