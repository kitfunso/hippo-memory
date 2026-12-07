#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitEnv } from '../lib/git-env.mjs';
import { isMainModule } from '../lib/is-main-module.mjs';

const SLASH = new Set(['ts', 'tsx', 'mts', 'mjs', 'cjs', 'js', 'astro', 'css']);
const HASH = new Set(['py', 'sh', 'ps1', 'yml', 'yaml']);
const CODE = new Set([...SLASH, ...HASH, 'html']);

const AREAS = [
  ['tests', ['tests/']],
  ['src', ['src/']],
  ['scripts', ['scripts/']],
  ['benchmarks', ['benchmarks/']],
  ['website, ui', ['website/', 'ui/']],
  ['ci', ['.github/']],
  ['docs', ['docs/']],
  ['tools, python, ext', ['tools/', 'python/', 'extensions/']],
];

const PY_SPACE = '\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const PY_STRIP = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, 'g');
const PY_BREAK = '\\n\\v\\f\\x1c\\x1d\\x1e\\x85\\u2028\\u2029';
const PY_LINE_BREAK = new RegExp(`[${PY_BREAK}]`);

const pyStrip = (text) => text.replace(PY_STRIP, '');

function area(path) {
  const hit = AREAS.find(([, prefixes]) => prefixes.some((prefix) => path.startsWith(prefix)));
  return hit ? hit[0] : 'other';
}

function extensionOf(path) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
}

function commentOnly(stripped, ext) {
  if (SLASH.has(ext)) {
    return ['//', '/*', '* ', '*/'].some((start) => stripped.startsWith(start)) || stripped === '*';
  }
  if (HASH.has(ext)) return stripped.startsWith('#') && !stripped.startsWith('#!');
  return ext === 'html' && stripped.startsWith('<!--');
}

export function countCodeLines(files) {
  const code = {};
  const byExt = {};
  let total = 0;
  for (const { path, text } of files) {
    const ext = extensionOf(path);
    const where = area(path);
    if (!CODE.has(ext) || where === 'docs') continue;
    for (const line of text.replace(/\r\n?/g, '\n').split(PY_LINE_BREAK)) {
      const stripped = pyStrip(line);
      if (stripped === '' || commentOnly(stripped, ext)) continue;
      code[where] = (code[where] ?? 0) + 1;
      byExt[ext] = (byExt[ext] ?? 0) + 1;
      total += 1;
    }
  }
  return { code, code_total: total, code_by_ext: byExt };
}

const decode = (bytes) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);

function git(repo, args, input) {
  const run = spawnSync('git', ['-C', repo, ...args], { input, env: gitEnv(), maxBuffer: 2 ** 31 - 1 });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.stderr || run.error}`);
  return run.stdout;
}

function* worktreeFiles(repo) {
  for (const path of new Set(decode(git(repo, ['ls-files', '-z'])).split('\0'))) {
    if (!CODE.has(extensionOf(path))) continue;
    try {
      yield { path, text: decode(readFileSync(`${repo}/${path}`)) };
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      continue;
    }
  }
}

function* revFiles(repo, rev) {
  const blobs = decode(git(repo, ['ls-tree', '-r', '-z', rev]))
    .split('\0')
    .map((entry) => /^\d+ blob (\w+)\t(.+)$/s.exec(entry))
    .filter((match) => match !== null && CODE.has(extensionOf(match[2])));
  const out = git(repo, ['cat-file', '--batch'], blobs.map((match) => `${match[1]}\n`).join(''));
  let at = 0;
  for (const [, , path] of blobs) {
    const header = out.subarray(at, out.indexOf(0x0a, at)).toString('latin1');
    const start = at + header.length + 1;
    const end = start + Number(header.split(' ')[2]);
    yield { path, text: decode(out.subarray(start, end)) };
    at = end + 1;
  }
}

function parseArgs(argv) {
  const args = { repo: resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'), rev: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') args.json = true;
    else if (argv[i] === '--rev' && argv[i + 1]) args.rev = argv[++i];
    else if (argv[i] === '--repo' && argv[i + 1]) args.repo = resolve(argv[++i]);
    else return null;
  }
  return args;
}

const fmt = (n) => n.toLocaleString('en-US').padStart(9);

function format(result) {
  const rows = [...AREAS.map(([name]) => name).filter((name) => name !== 'docs'), 'other'];
  const lines = rows.filter((name) => name in result.code).map((name) => `${name.padEnd(20)}${fmt(result.code[name])}`);
  return [...lines, `${'total'.padEnd(20)}${fmt(result.code_total)}`].join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error('usage: node scripts/size/count.mjs [--rev <rev>] [--repo <dir>] [--json]');
    return 2;
  }
  const files = args.rev === null ? worktreeFiles(args.repo) : revFiles(args.repo, args.rev);
  const result = { rev: args.rev ?? 'worktree', ...countCodeLines(files) };
  console.log(args.json ? JSON.stringify(result, null, 2) : format(result));
  return 0;
}

if (isMainModule(import.meta.url)) process.exitCode = main();
