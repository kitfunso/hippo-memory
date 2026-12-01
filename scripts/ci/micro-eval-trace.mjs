#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { parse } from 'yaml';

const CI_YML = '.github/workflows/ci.yml';
const JOB = 'micro-eval';
const CLI_BIN = 'bin/hippo.js';
const CONFIG_EXTENSIONS = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'];
const VITEST_CONFIGS = ['vitest', 'vite'].flatMap((name) => CONFIG_EXTENSIONS.map((ext) => `${name}.config.${ext}`));
const SOURCE = /\.(?:ts|mts|cts|mjs|cjs|js)$/;
const PATH_TEXT = /^[\w@./-]{3,200}$/;
const NAMES_A_FILE = /\/|\.(?:ts|mts|cts|mjs|cjs|js|json|py)$/;
const EXTRA_EXTENSIONS = ['.js', '.cjs', '.mjs', '.mts', '.cts'];
const INLINE_CODE_FLAGS = ['-e', '--eval', '-p', '--print'];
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
const TSC_FLAGS = flags(['-p', '--project'], []);
const VITEST_ROOT_FLAGS = ['--root', '-r', '--dir'];

function commandsOf(body) {
  return body
    .replace(/\\\r?\n/g, ' ')
    .split(/\n|&&|\|\||;|\|/)
    .map((c) => c.trim())
    .filter((c) => c && !c.startsWith('#'));
}

function argsOf(words, from, known, { endsAtScript = false } = {}) {
  const positional = [];
  const named = [];
  const seen = new Set();
  const valued = [];
  for (let i = from; i < words.length; i++) {
    const word = words[i];
    if (!word.startsWith('-')) {
      if (endsAtScript) {
        positional.push(...words.slice(i));
        break;
      }
      positional.push(word);
      continue;
    }
    const equals = word.indexOf('=');
    const name = equals > 0 ? word.slice(0, equals) : word;
    seen.add(name);
    const hasFile = known.files.has(name);
    if (!hasFile && !known.values.has(name)) continue;
    const value = equals > 0 ? word.slice(equals + 1) : words[++i];
    if (hasFile && value !== undefined) named.push(value);
    if (value !== undefined) valued.push([name, value]);
  }
  return { positional, named, seen, valued };
}

function stepOf(command, dir) {
  const words = command.split(/\s+/);
  while (ENV_ASSIGNMENT.test(words[0])) words.shift();
  const here = (list) => list.map((w) => (w.startsWith('/') ? posix.normalize(w) : posix.join(dir, w)));
  const untraced = { kind: 'untraced', files: [], dir, command };
  if (words[0] === 'npx' && words[1] === 'vitest' && words[2] === 'run') {
    const { positional, named, seen } = argsOf(words, 3, VITEST_FLAGS);
    if (!positional.length || VITEST_ROOT_FLAGS.some((flag) => seen.has(flag))) return untraced;
    return { kind: 'vitest', files: here([...named, ...positional]), configured: named.length > 0, dir, command };
  }
  if (/^python3?$/.test(words[0])) {
    const { positional } = argsOf(words, 1, PYTHON_FLAGS);
    return { kind: 'python', files: here(positional.slice(0, 1)), dir, command };
  }
  if (words[0] === 'node') {
    const { positional, named, seen } = argsOf(words, 1, NODE_FLAGS, { endsAtScript: true });
    const entries = seen.has('--test') ? positional.filter((w) => !w.startsWith('-')) : positional.slice(0, 1);
    if (!entries.length) return untraced;
    return { kind: 'node', files: here([...named, ...entries]), dir, command };
  }
  return NO_TRACE_NEEDED.test(words.join(' ')) ? null : untraced;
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
  const sibling = base
    .replace(/\.js$/, '.ts')
    .replace(/\.mjs$/, '.mts')
    .replace(/\.cjs$/, '.cts');
  const candidates = [base, sibling, `${base}.ts`, `${base}/index.ts`];
  if (spec.startsWith('.') && !posix.extname(base)) {
    candidates.push(...EXTRA_EXTENSIONS.map((ext) => `${base}${ext}`));
    candidates.push(...EXTRA_EXTENSIONS.map((ext) => `${base}/index${ext}`));
  }
  return candidates.find(isFile) ?? null;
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

function vitestConfigOf(root, dir) {
  return VITEST_CONFIGS.map((name) => posix.join(dir, name)).find((file) => existsSync(`${root}/${file}`));
}

function wordsOf(body) {
  const commands = [];
  let words = [];
  let word = null;
  let quote = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };
  for (const ch of body.replace(/\\\r?\n/g, ' ')) {
    if (quote) {
      if (ch === quote) quote = null;
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= '';
    } else if (/[;|&\n]/.test(ch)) {
      endCommand();
    } else if (/\s/.test(ch)) {
      endWord();
    } else {
      word = (word ?? '') + ch;
    }
  }
  endCommand();
  return commands;
}

const namesAFile = (code) =>
  [...code.matchAll(/(['"`])([^'"`]*)\1/g)].some(([, , text]) => PATH_TEXT.test(text) && NAMES_A_FILE.test(text));

function addFile(ctx, file, command) {
  const path = posix.normalize(file);
  if (statSync(`${ctx.root}/${path}`, { throwIfNoEntry: false })?.isFile()) ctx.files.add(path);
  else ctx.untraced.push(command);
}

function addNodeStep(ctx, words, command) {
  const { positional, named, valued } = argsOf(words, 1, NODE_FLAGS, { endsAtScript: true });
  const inline = valued.filter(([name]) => INLINE_CODE_FLAGS.includes(name));
  if (inline.some(([, code]) => namesAFile(code)) || (!inline.length && !positional.length)) {
    ctx.untraced.push(command);
  }
  for (const file of [...named, ...(inline.length ? [] : positional.slice(0, 1))]) addFile(ctx, file, command);
}

function addManifests(ctx, dirs) {
  const checked = new Set();
  for (const start of dirs) {
    for (let dir = start; !checked.has(dir); dir = posix.dirname(dir)) {
      checked.add(dir);
      const manifest = dir === '.' ? 'package.json' : `${dir}/package.json`;
      if (existsSync(`${ctx.root}/${manifest}`)) ctx.files.add(manifest);
    }
  }
}

function addTsConfig(ctx, config, command) {
  const base = resolve(ctx.root).replaceAll('\\', '/');
  const host = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} };
  const parsed = ts.getParsedCommandLineOfConfigFile(`${base}/${config}`, {}, host);
  if (!parsed || parsed.errors.length > 0 || parsed.projectReferences?.length) {
    ctx.untraced.push(command);
    return;
  }
  const inRepo = (path) => {
    const rel = path.toLowerCase().startsWith(`${base.toLowerCase()}/`) ? path.slice(base.length + 1) : null;
    return rel && !rel.startsWith('node_modules/') ? rel : null;
  };
  const configs = [`${base}/${config}`, ...(parsed.options.configFile?.extendedSourceFiles ?? [])];
  const compiled = parsed.fileNames.map(inRepo).filter(Boolean);
  for (const file of [...configs.map(inRepo).filter(Boolean), ...compiled]) ctx.files.add(file);
  addManifests(ctx, new Set(compiled.map((file) => posix.dirname(file))));
}

function addTscStep(ctx, words, command) {
  const { positional, named, seen } = argsOf(words, 1, TSC_FLAGS);
  if (positional.length || seen.has('-b') || seen.has('--build')) {
    ctx.untraced.push(command);
    return;
  }
  const given = named[0] ?? 'tsconfig.json';
  addTsConfig(ctx, posix.normalize(given.endsWith('.json') ? given : `${given}/tsconfig.json`), command);
}

function runScript(ctx, name) {
  if (ctx.ran.has(name)) return;
  ctx.ran.add(name);
  for (const hook of [`pre${name}`, name, `post${name}`]) {
    const body = ctx.scripts[hook];
    if (body === undefined && hook === name) ctx.untraced.push(`npm run ${name}`);
    for (const words of body === undefined ? [] : wordsOf(body)) addStep(ctx, words);
  }
}

function addStep(ctx, words) {
  const command = words.join(' ');
  if (words[0] === 'npm' && /^run(?:-script)?$/.test(words[1] ?? '') && words[2]) runScript(ctx, words[2]);
  else if (words[0] === 'node') addNodeStep(ctx, words, command);
  else if (words[0] === 'tsc') addTscStep(ctx, words, command);
  else ctx.untraced.push(command);
}

export function buildInputs(root = '.') {
  const manifest = `${root}/package.json`;
  const ctx = {
    root,
    scripts: existsSync(manifest) ? (JSON.parse(readFileSync(manifest, 'utf8')).scripts ?? {}) : {},
    files: new Set(existsSync(manifest) ? ['package.json'] : []),
    untraced: [],
    ran: new Set(),
  };
  if (ctx.scripts.build !== undefined) runScript(ctx, 'build');
  return { files: [...ctx.files].sort(), untraced: ctx.untraced };
}

function entriesOf(root, steps) {
  const build = buildInputs(root);
  const entries = new Set(build.files);
  const untraced = [...build.untraced];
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
    }
    const config = step.kind === 'vitest' && !step.configured ? vitestConfigOf(root, step.dir) : undefined;
    if (config) entries.add(config);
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
