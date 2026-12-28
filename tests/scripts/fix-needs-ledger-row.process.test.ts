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

type Commit = readonly [title: string, files: Record<string, string | null>];

interface PullRequest {
  readonly title?: string;
  readonly branch: readonly Commit[];
  readonly master?: readonly Commit[];
  readonly takesMaster?: boolean;
}

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), 'ledger-row-'));
  folders.push(root);
  return root;
}

function write(root: string, files: Commit[1]): void {
  for (const [file, text] of Object.entries(files)) {
    if (text === null) {
      rmSync(join(root, file));
      continue;
    }
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}

/** A merge commit as a pull request checks it out: parent 1 is master, parent 2 the PR head. */
function mergeRef({ branch, master = [], takesMaster = false }: PullRequest): string {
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
  commit(['chore: start', { [LEDGER]: ledger(), ...START, 'src/a.ts': 'one\n' }]);
  git('checkout', '-q', '-b', 'pr');
  branch.forEach(commit);
  git('checkout', '-q', 'master');
  master.forEach(commit);
  if (takesMaster) {
    git('checkout', '-q', 'pr');
    git('merge', '-q', '-m', 'Merge master', 'master');
    git('checkout', '-q', 'master');
  }
  git('merge', '-q', '--no-ff', '-m', 'Merge pr', 'pr');
  return root;
}

const run = (cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, args, { cwd, env: { ...gitEnv(), ...env }, encoding: 'utf8' });

const gate = (pr: PullRequest) =>
  run(mergeRef(pr), [join(SCRIPTS, 'defects/require-row.mjs'), 'HEAD^1', 'HEAD'], { PR_TITLE: pr.title ?? '' });

const SRC = { 'src/a.ts': 'two\n' };
const note = (line: string) => ({ [NOTE]: `### Fixed\n\n- Alder.\n\n${line}\n` });
const EXAMPLE = 'No ledger row: a typo in a message';
const REASON = note(EXAMPLE);
const TESTS = { 'tests/a.test.ts': 'x\n' };
const FIX: Commit = ['fix: Alder reads Birch', SRC];
const FIX_NOTED: Commit = ['fix: Alder reads Birch', { ...SRC, ...REASON }];
const LISTED: Commit = ['fix: Alder reads Birch', { ...SRC, [LEDGER]: ledger(row('DI-0001')) }];
const CEDAR: Commit = ['fix(cli): Cedar', { 'src/b.ts': 'two\n' }];
const FEATURE: Commit = ['feat: Cedar', { 'src/b.ts': 'two\n' }];
const DOCS: Commit = ['docs: Birch', { 'README.md': 'x\n' }];
const START = { 'changelog.d/fix-birch.md': '### Fixed\n\n- Birch.\n' };
const FOLD: Commit = [
  'chore: release 9.9.9',
  { 'changelog.d/fix-birch.md': null, 'CHANGELOG.md': 'Birch.\n', 'src/version.ts': '9.9.9\n' },
];

describe('the ledger row a fix must add', () => {
  it('is checked by the checks job of every pull request, with the title in an environment variable', () => {
    const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const { jobs }: { jobs: { checks: { steps: { run?: string; if?: string; env?: object }[] } } } = parse(workflow);
    const step = jobs.checks.steps.find((s) => s.run === 'node scripts/defects/require-row.mjs HEAD^1 HEAD');
    expect(step?.if).toBe("github.event_name == 'pull_request'");
    expect(step?.env).toEqual({ PR_TITLE: `\${{ github.event.pull_request.title }}` });
  });

  it.each<[string, number, PullRequest]>([
    ['passes a fix that adds a row', 0, { branch: [FIX, ['test: list it', { [LEDGER]: ledger(row('DI-0001')) }]] }],
    ['passes a fix that changes a row', 0, { branch: [['fix: Alder', { ...SRC, [LEDGER]: CHANGED }]] }],
    ['passes a fix whose note gives a reason', 0, { branch: [FIX, ['docs: note', REASON]] }],
    ['passes a docs commit that touches src', 0, { title: 'docs: fix a typo', branch: [['docs: fix a typo', SRC]] }],
    ['passes a fix that touches only tests', 0, { title: 'fix: a flaky test', branch: [['fix: a flaky test', TESTS]] }],
    ['passes a release that folds the notes', 0, { title: 'chore: release 9.9.9', branch: [FOLD], master: [DOCS] }],
    ['passes a docs branch cut from a fix that landed', 0, { branch: [FIX, DOCS], master: [LISTED] }],
    ['passes it too with master merged in', 0, { branch: [FIX, DOCS], master: [LISTED], takesMaster: true }],
    ['passes a feature in src cut from a fix that landed', 0, { branch: [FIX, FEATURE], master: [LISTED] }],
    ['refuses a fix with no row', 1, { branch: [FIX] }],
    ['refuses a scoped fix with no row', 1, { branch: [['fix(cli): Alder reads Birch', SRC]] }],
    ['refuses a fix that only the title names', 1, { title: 'fix: Alder reads Birch', branch: [['wip', SRC]] }],
    ['refuses a scoped fix that only the title names', 1, { title: 'fix(cli): Alder', branch: [['wip', SRC]] }],
    ['refuses a reason with no text', 1, { branch: [FIX, ['docs: note', note('No ledger row:')]] }],
    ['refuses the reason of the template', 1, { branch: [FIX, ['docs: note', note('No ledger row: <reason>')]] }],
    [
      'refuses a reason outside a note',
      1,
      { branch: [FIX, ['docs: how', { 'changelog.d/README.md': `${EXAMPLE}\n` }]] },
    ],
    ['refuses a reason taken back', 1, { branch: [FIX_NOTED, ['docs: note', note('')]] }],
    ['refuses when only master changed a row', 1, { branch: [FIX], master: [['test: theirs', { [LEDGER]: CHANGED }]] }],
    ['refuses a new fix cut from a fix that landed with its row', 1, { branch: [LISTED, CEDAR], master: [LISTED] }],
    [
      'refuses a new fix cut from a fix that landed with its reason',
      1,
      { branch: [FIX_NOTED, CEDAR], master: [FIX_NOTED], takesMaster: true },
    ],
  ])('%s', (_name, status, pr) => {
    const result = gate(pr);
    expect([result.status, result.stderr]).toEqual([
      status,
      status === 0 ? '' : expect.stringContaining('require-row'),
    ]);
  });

  it('says in its first line what to add and where, then names each fix once', () => {
    const { stderr } = gate({ title: FIX[0], branch: [FIX, CEDAR] });
    expect(stderr.split('\n')).toEqual([
      `require-row: this pull request fixes a bug in src/: add a row to "intake" in ${LEDGER}, or a line "No ledger row: <reason>" to its note in changelog.d/.`,
      'How to write a row: "Add a row" in tests/property/README.md. The titles that say fix:',
      '  fix: Alder reads Birch',
      '  fix(cli): Cedar',
      '',
    ]);
  });

  it('keeps the reason line out of CHANGELOG.md when the notes are folded', () => {
    const root = folder();
    write(root, {
      'package.json': '{"version":"1.0.0"}',
      'CHANGELOG.md': '# Changelog\n',
      ...REASON,
      'changelog.d/fix-birch.md': 'No ledger row: nothing for a user\n',
    });
    expect(run(root, [join(SCRIPTS, 'changelog-fragments.mjs'), 'fold', '2026-01-02']).status).toBe(0);
    const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
    expect(changelog).toContain('- Alder.');
    expect(changelog).not.toContain('No ledger row');
  });
});
