/** A pull request that fixes a bug in src/ adds a defect ledger row or says why not, and the note stays out of the changelog. */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { gitEnv } from '../../scripts/lib/git-env.mjs';

const SCRIPTS = join(import.meta.dirname, '..', '..', 'scripts');
const LEDGER = 'tests/property/defect-ledger.json';
const NOTE = 'changelog.d/fix-alder.md';

const row = (id: string, state = 'listed') => ({ id, behaviour: 'Alder reads Birch', sources: ['#1'], state });
const ledger = (...intake: object[]) => JSON.stringify({ rows: [row('D-0001')], intake });

const CHANGED = JSON.stringify({ rows: [row('D-0001', 'gone')], intake: [] });

type Commit = readonly [title: string, files: Record<string, string>];

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), 'ledger-row-'));
  folders.push(root);
  return root;
}

function write(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}

/** A merge commit as a pull request checks it out: parent 1 is master, parent 2 the PR head. */
function mergeRef(branch: readonly Commit[], master: readonly Commit[] = []): string {
  const root = folder();
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: root,
      env: gitEnv(),
      stdio: 'pipe',
    });
  const commit = ([title, files]: Commit) => {
    write(root, files);
    git('add', '-A');
    git('commit', '-q', '-m', title);
  };
  git('init', '-q', '-b', 'master');
  commit(['chore: start', { [LEDGER]: ledger(), 'changelog.d/README.md': 'notes\n', 'src/a.ts': 'one\n' }]);
  git('checkout', '-q', '-b', 'pr');
  branch.forEach(commit);
  git('checkout', '-q', 'master');
  master.forEach(commit);
  git('merge', '-q', '--no-ff', '-m', 'Merge pr', 'pr');
  return root;
}

const run = (cwd: string, script: string, ...args: string[]) =>
  spawnSync(process.execPath, [join(SCRIPTS, script), ...args], { cwd, env: gitEnv(), encoding: 'utf8' });

const SRC = { 'src/a.ts': 'two\n' };
const note = (line: string) => ({ [NOTE]: `### Fixed\n\n- Alder.\n\n${line}\n` });
const FIX: Commit = ['fix: Alder reads Birch', SRC];

describe('the ledger row a fix must add', () => {
  it('is checked by the checks job of every pull request', () => {
    const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const { jobs }: { jobs: { checks: { steps: { run?: string; if?: string }[] } } } = parse(workflow);
    const step = jobs.checks.steps.find((s) => s.run === 'node scripts/defects/require-row.mjs HEAD^1 HEAD^2');
    expect(step?.if).toBe("github.event_name == 'pull_request'");
  });

  it.each<[string, number, readonly Commit[], (readonly Commit[])?]>([
    ['passes a fix that adds a row', 0, [FIX, ['test: list it', { [LEDGER]: ledger(row('DI-0001')) }]]],
    ['passes a fix that changes a row', 0, [['fix: Alder', { ...SRC, [LEDGER]: CHANGED }]]],
    ['passes a fix whose note gives a reason', 0, [FIX, ['docs: note', note('No ledger row: a typo in a message')]]],
    ['passes a docs commit that touches src', 0, [['docs: a comment in Alder', SRC]]],
    ['passes a fix that touches only tests', 0, [['fix: a flaky Alder test', { 'tests/a.test.ts': 'x\n' }]]],
    ['refuses a fix with no row', 1, [FIX]],
    ['refuses a scoped fix with no row', 1, [['fix(cli): Alder reads Birch', SRC]]],
    ['refuses a reason with no text', 1, [FIX, ['docs: note', note('No ledger row:')]]],
    ['refuses when only master changed a row', 1, [FIX], [['test: theirs', { [LEDGER]: CHANGED }]]],
  ])('%s', (_name, status, branch, master) => {
    const result = run(mergeRef(branch, master), 'defects/require-row.mjs', 'HEAD^1', 'HEAD^2');
    expect([result.status, result.stderr]).toEqual([
      status,
      status === 0 ? '' : expect.stringContaining('require-row'),
    ]);
  });

  it('names the commit and both ways to mend it', () => {
    const { stderr } = run(mergeRef([FIX]), 'defects/require-row.mjs', 'HEAD^1', 'HEAD^2');
    expect(stderr).toContain('fix: Alder reads Birch');
    expect(stderr).toContain(`Add a row to "intake" in ${LEDGER}`);
    expect(stderr).toContain('No ledger row: <reason>');
  });

  it('keeps the reason line out of CHANGELOG.md when the notes are folded', () => {
    const root = folder();
    write(root, {
      'package.json': '{"version":"1.0.0"}',
      'CHANGELOG.md': '# Changelog\n',
      ...note('No ledger row: a typo in a message'),
      'changelog.d/fix-birch.md': 'No ledger row: nothing for a user\n',
    });
    expect(run(root, 'changelog-fragments.mjs', 'fold', '2026-01-02').status).toBe(0);
    const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
    expect(changelog).toContain('- Alder.');
    expect(changelog).not.toContain('No ledger row');
  });
});
