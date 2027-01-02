/** A change adds no line with a path into a person's home folder, and the eval scripts write such a path as ~/. */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gitEnv } from '../../scripts/lib/git-env.mjs';
import { fromHomeLabel, homeLabel, homePaths } from '../../scripts/lib/home-paths.mjs';
import { loadInputs, parseArgs } from '../../scripts/token-eval/z0-analyze.mjs';
import { inputHashes } from '../../scripts/token-eval/z0-blind.mjs';
import { inputArgs } from '../../scripts/token-eval/z0-cost-by-kind.mjs';
import { shellHippoCheck } from '../../scripts/token-eval/homes.mjs';
import { PRICES, generate, jsonl } from '../fixtures/z0-gen.js';

const CHECK = join(import.meta.dirname, '..', '..', 'scripts', 'checks', 'check-open-core.mjs');
const RESULT = 'docs/evals/new-result.md';

// Built from parts, so the lines of this file pass the check they test.
const at = (sep: string, ...parts: string[]) => parts.join(sep);
const FORMS = (sep: string, name: string) => [
  at(sep, 'C:', 'Users', name, 'run'),
  at(sep, '', 'c', 'Users', name, 'run'),
  at(sep, '', 'Users', name, 'run'),
  at(sep, '', 'home', name, 'run'),
];

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), 'home-paths-'));
  folders.push(root);
  return root;
}

/** Runs the check on one commit that leaves `file` holding `after`, on top of one holding `before`. */
function check(after: string | Buffer, { before = 'start\n', file = RESULT, message = 'docs: a result' } = {}) {
  const root = folder();
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: root,
      env: gitEnv(),
      stdio: 'pipe',
    });
  const commit = (text: string | Buffer, title: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', title);
  };
  git('init', '-q');
  commit(before, 'chore: start');
  commit(after, message);
  const env = { ...gitEnv(), GITHUB_EVENT_PATH: '', GITHUB_EVENT_NAME: '' };
  return spawnSync(process.execPath, [CHECK, '--base', 'HEAD~1'], { cwd: root, env, encoding: 'utf8' });
}

describe('the check on added lines', () => {
  const BOB = [...FORMS('/', 'bob'), ...FORMS('\\', 'bob'), ...FORMS('\\\\', 'bob')];

  it.each(BOB)('refuses a new result file that holds %s', (path) => {
    const run = check(`ran in ${path}\n`);
    expect([run.status, run.stderr.includes(`${RESULT}: `)]).toEqual([1, true]);
  });

  it.each([
    ['an HTML tag', 'docs/evals/new-result.html', (path: string) => `<li>ran in <code>${path}</code></li>`],
    ['Markdown bold', RESULT, (path: string) => `ran in **${path}**`],
    ['Markdown italic', RESULT, (path: string) => `ran in _${path}_`],
    ['a quote mark', RESULT, (path: string) => `>${path}`],
    ['a pasted diff sign', RESULT, (path: string) => `-${path}`],
    ['two pluses of the line itself', RESULT, (path: string) => `++ ls ${path}`],
  ])('refuses every form after %s', (_, file, wrap) => {
    const run = check(`${FORMS('/', 'bob').map(wrap).join('\n')}\n`, { file });
    expect([run.status, run.stderr.split(`${file}: `).length - 1]).toEqual([1, 4]);
  });

  const allowed = ['you', 'me', 'user', 'runner', 'runneradmin', 'node', 'u', 'alice', 'You', 'you_', '<name>'];
  allowed.push('$USER', '{user}', '...');

  it('does not end a refused run with the word clean', () => {
    const run = check(`ran in ${at('/', '', 'home', 'bob')}\n`);
    expect([run.status, run.stdout.includes('clean')]).toEqual([1, false]);
  });

  it('passes allowed names, placeholders, ~ and folders that are only called home or users', () => {
    const inside = [at('/', '~', 'home', 'bob'), at('/', 'src', 'home', 'bob'), at('/', '', 'users', 'bob')];
    const lines = [...allowed.flatMap((name) => FORMS('/', name)), ...inside];
    expect(check(`${lines.join('\n')}\n`).status).toBe(0);
  });

  it('refuses a changed line and leaves an old line alone', () => {
    const old = `ran in ${at('/', '', 'home', 'bob')}\n`;
    expect(check(`${old}more\n`, { before: old }).status).toBe(0);
    expect(check(`${old.trim()} again\n`, { before: old }).status).toBe(1);
  });

  it('is not cleared by the open-core override, and reads a UTF-16 file and a file outside src', () => {
    const line = `${at('/', 'C:', 'Users', 'bob')}\n`;
    expect(check(line, { message: 'docs: x\n\nopen-core: reviewed' }).status).toBe(1);
    expect(check(Buffer.from(`\uFEFF${line}`, 'utf16le'), { file: 'notes.txt' }).status).toBe(1);
  });

  it.each([
    ['a JSON line break', `"stdout":"ok\\n${at('/', '', 'home', 'bob')}"`],
    ['a file URL', `at file://${at('/', '', 'home', 'bob', 'x.js')}`],
    ['a WSL mount', at('/', '', 'mnt', 'c', 'Users', 'bob')],
    ['a lower-case drive', at('/', 'c:', 'users', 'bob')],
  ])('finds a path after %s', (_, text) => {
    expect(homePaths(text)).toHaveLength(1);
  });
});

describe('a result file names the home folder as ~', () => {
  it.each([
    [posix, at('/', '', 'home', 'bob'), at('/', '', 'home', 'bob', 'runs', 'a.jsonl'), '~/runs/a.jsonl'],
    [posix, at('/', '', 'home', 'bob'), at('/', '', 'home', 'bobby', 'a.jsonl'), null],
    [posix, at('/', '', 'home', 'bob'), 'runs/a.jsonl', null],
    // Windows hands the home folder with backslashes, and argv may use the other slash and case.
    [win32, at('\\', 'C:', 'Users', 'Bob'), at('/', 'c:', 'users', 'bob', 'runs', 'a.jsonl'), '~/runs/a.jsonl'],
  ])('labels a path (%#)', (paths, home, file, label) => {
    expect(homeLabel(file, home, paths)).toBe(label ?? file);
  });

  it('in the input hashes and warnings, and reopens those labels', () => {
    const home = folder();
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const corpus = generate();
    writeFileSync(join(home, 'runs.jsonl'), jsonl(corpus.records));
    writeFileSync(join(home, 'plan.json'), JSON.stringify(corpus.plan));
    writeFileSync(join(home, 'prices.json'), JSON.stringify(PRICES));
    const flags = [
      '--runs',
      join(home, 'runs.jsonl'),
      '--plan',
      join(home, 'plan.json'),
      '--prices',
      join(home, 'prices.json'),
    ];
    const args = parseArgs(flags);
    const hashes = inputHashes(args, home).filter((h) => h.role !== 'source');
    expect(hashes.map((h) => h.file)).toEqual(['~/runs.jsonl', '~/plan.json', '~/prices.json']);
    // The made-up corpus has records the reader warns about, each named by its file and line.
    const { warnings } = loadInputs(args, home);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.filter((w) => !w.startsWith('~/runs.jsonl line '))).toEqual([]);
    expect(fromHomeLabel('~/runs.jsonl')).toBe(join(home, 'runs.jsonl'));
    const round = [...hashes, { ...hashes[0]!, role: 'grading' }, { ...hashes[0]!, role: 'drop-list' }];
    const files = { grading: join(home, 'runs.jsonl'), dropList: join(home, 'runs.jsonl') };
    expect(inputArgs(round, files).runs).toEqual([join(home, 'runs.jsonl')]);
  });

  // Windows asks Git Bash and cygpath, which the label cases above cover.
  it.skipIf(process.platform === 'win32')('in the message about a hippo the shell should not find', () => {
    const home = folder();
    vi.stubEnv('HOME', home);
    mkdirSync(join(home, 'bin'));
    writeFileSync(join(home, 'bin', 'hippo'), '#!/bin/sh\n', { mode: 0o755 });
    // A login shell reads this after the system profile has set PATH.
    writeFileSync(join(home, '.profile'), 'PATH="$HOME/bin:$PATH"\n');
    const dirs = { work: home, bin: join(home, 'run', 'bin') };
    expect(() => shellHippoCheck('A0', dirs, { ...process.env }, 'sh', 'alder/A0')).toThrow(
      'resolves hippo to ~/bin/hippo,',
    );
  });
});
