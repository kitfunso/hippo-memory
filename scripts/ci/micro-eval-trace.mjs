#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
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
const HAS_EXTENSION = /\.\w+$/;
const EXTRA_EXTENSIONS = ['.js', '.cjs', '.mjs', '.mts', '.cts'];
const INLINE_CODE_FLAGS = ['-e', '--eval', '-p', '--print'];
const BUILT_TEST = /\.(?:process|server)\.test\.(?:ts|mjs)$/;
const NO_TRACE_NEEDED = /^(?:npm ci|npm run build|npm install --no-save @?[\w.-]+(?:\/[\w.-]+)?@[\w.-]+)$/;
const ENV_ASSIGNMENT = /^[A-Za-z_]\w*=[\w-]*$/;
const ANY_ASSIGNMENT = /^[A-Za-z_]\w*=/;
const BASH = /^(?:bash|sh)(?: |$)/;
const UNQUOTED_SPECIAL = /[$`*?[\]{}<>()~\\!]/;
const QUOTED_SPECIAL = /[$`]/;
const PURE_CALLS = new Set(['log', 'error', 'warn', 'exit', 'write', 'rmSync', 'mkdirSync', 'writeFileSync']);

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
  const text = body.replace(/\\\r?\n/g, ' ');
  const commands = [];
  let words = [];
  let word = null;
  let quote = null;
  let dynamic = false;
  let from = -1;
  const endCommand = (at) => {
    if (word !== null) words.push(word);
    if (words.length) commands.push({ words, text: text.slice(from, at).trim(), dynamic });
    words = [];
    word = null;
    dynamic = false;
    from = -1;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!quote && word === null && ch === '#') {
      endCommand(i);
      const eol = text.indexOf('\n', i);
      i = eol < 0 ? text.length : eol - 1;
      continue;
    }
    if (from < 0 && !quote && !/[\s;|&]/.test(ch)) from = i;
    if (quote) {
      if (ch === quote) quote = null;
      else {
        dynamic ||= quote === '"' && QUOTED_SPECIAL.test(ch);
        word += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= '';
    } else if (/[;|&\n]/.test(ch)) {
      endCommand(i);
    } else if (/\s/.test(ch)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      dynamic ||= UNQUOTED_SPECIAL.test(ch);
      word = (word ?? '') + ch;
    }
  }
  dynamic ||= quote !== null;
  endCommand(text.length);
  return commands;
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

function withoutEnv(words) {
  const rest = [...words];
  while (ENV_ASSIGNMENT.test(rest[0] ?? '')) rest.shift();
  return ANY_ASSIGNMENT.test(rest[0] ?? '') ? null : rest;
}

function nodeOf(words) {
  const { positional, named, seen, valued } = argsOf(words, 1, NODE_FLAGS, { endsAtScript: true });
  const inline = valued.filter(([name]) => INLINE_CODE_FLAGS.includes(name)).map(([, code]) => code);
  const entries = seen.has('--test') ? positional.filter((w) => !w.startsWith('-')) : positional.slice(0, 1);
  return { named, entries, inline };
}

const unread = (command, dir = '.') => ({ kind: 'untraced', files: [], dir, command });

function stepOf({ words: given, text, dynamic }, dir) {
  const here = (list) => list.map((w) => (w.startsWith('/') ? posix.normalize(w) : posix.join(dir, w)));
  const untraced = unread(text, dir);
  const words = dynamic ? null : withoutEnv(given);
  if (!words) return untraced;
  if (words[0] === 'npx' && words[1] === 'vitest' && words[2] === 'run') {
    const { positional, named, seen } = argsOf(words, 3, VITEST_FLAGS);
    if (!positional.length || VITEST_ROOT_FLAGS.some((flag) => seen.has(flag))) return untraced;
    return { kind: 'vitest', files: here([...named, ...positional]), configured: named.length > 0, dir, command: text };
  }
  if (/^python3?$/.test(words[0])) {
    const { positional } = argsOf(words, 1, PYTHON_FLAGS);
    return { kind: 'python', files: here(positional.slice(0, 1)), dir, command: text };
  }
  if (words[0] === 'node') {
    const { named, entries, inline } = nodeOf(words);
    if (inline.length || !entries.length) return untraced;
    return { kind: 'node', files: here([...named, ...entries]), dir, command: text };
  }
  return NO_TRACE_NEEDED.test(words.join(' ')) ? null : untraced;
}

export function stepsOf(workflowText, job = JOB) {
  const found = parse(workflowText)?.jobs?.[job];
  if (!found) throw new Error(`the workflow has no job named ${job}`);
  if (found.uses) return [unread(`uses: ${found.uses}`)];
  const inherited = found.defaults?.run;
  return (found.steps ?? [])
    .flatMap((step) => {
      if (step.run === undefined) return String(step.uses ?? '').startsWith('./') ? [unread(`uses: ${step.uses}`)] : [];
      const dir = String(step['working-directory'] ?? inherited?.['working-directory'] ?? '.');
      if (!BASH.test(String(step.shell ?? inherited?.shell ?? 'bash'))) return [unread(String(step.run).trim(), dir)];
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

function namerOf(root) {
  const rootFiles = new Set(
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => entry.name),
  );
  return (text) => PATH_TEXT.test(text) && (text.includes('/') || HAS_EXTENSION.test(text) || rootFiles.has(text));
}

function loadsOf(root, file, scan) {
  const found = new Set();
  const dir = posix.dirname(file);
  for (const spec of stringsOf(file, readFileSync(`${root}/${file}`, 'utf8'))) {
    if (!scan.names(spec)) continue;
    const key = `${dir}\0${spec}`;
    if (!scan.known.has(key)) scan.known.set(key, resolveSpec(root, file, spec, scan.dist));
    const resolved = scan.known.get(key);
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

function addFile(ctx, file, command) {
  const path = posix.normalize(file);
  if (statSync(`${ctx.root}/${path}`, { throwIfNoEntry: false })?.isFile()) ctx.files.add(path);
  else ctx.untraced.push(command);
}

function isPureCall(node) {
  const callee = node.expression;
  const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
  if (ts.isIdentifier(callee) && name === 'require') {
    const [spec] = node.arguments;
    return spec !== undefined && ts.isStringLiteral(spec) && builtinModules.includes(spec.text.replace(/^node:/, ''));
  }
  return PURE_CALLS.has(name);
}

function readsNothing(code, names) {
  let clean = true;
  const visit = (node) => {
    const call = ts.isCallExpression(node) && !isPureCall(node);
    const literal = (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && names(node.text);
    if (call || literal || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) clean = false;
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('inline.js', code, ts.ScriptTarget.Latest));
  return clean;
}

function addNodeStep(ctx, words, command) {
  const { named, entries, inline } = nodeOf(words);
  if ((!inline.length && !entries.length) || !inline.every((code) => readsNothing(code, ctx.names))) {
    ctx.untraced.push(command);
  }
  for (const file of [...named, ...(inline.length ? [] : entries)]) addFile(ctx, file, command);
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
  if (positional.length || named.length > 1 || seen.has('-b') || seen.has('--build')) {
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
    for (const command of body === undefined ? [] : commandsOf(body)) addStep(ctx, command);
  }
}

const isNpmRun = (words) =>
  words.length === 3 && words[0] === 'npm' && /^run(?:-script)?$/.test(words[1]) && !words[2].startsWith('-');

function addStep(ctx, { words, text, dynamic }) {
  if (dynamic) ctx.untraced.push(text);
  else if (isNpmRun(words)) runScript(ctx, words[2]);
  else if (words[0] === 'node') addNodeStep(ctx, words, text);
  else if (words[0] === 'tsc') addTscStep(ctx, words, text);
  else ctx.untraced.push(text);
}

export function buildInputs(root = '.') {
  const manifest = `${root}/package.json`;
  const ctx = {
    root,
    scripts: existsSync(manifest) ? (JSON.parse(readFileSync(manifest, 'utf8')).scripts ?? {}) : {},
    files: new Set(existsSync(manifest) ? ['package.json'] : []),
    untraced: [],
    ran: new Set(),
    names: namerOf(root),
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
  const scan = { dist, known: new Map(), names: namerOf(root) };
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    if (!SOURCE.test(next) || !into(next)) continue;
    for (const dep of loadsOf(root, next, scan)) {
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
  return { files, untraced };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const trace = microEvalTrace();
  console.log(process.argv.includes('--json') ? JSON.stringify(trace, null, 2) : trace.files.join('\n'));
}
