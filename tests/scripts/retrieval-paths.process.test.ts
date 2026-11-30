import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const SCRIPT = resolve('scripts/ci/retrieval-paths.mjs');
const CI_STEPS = [
  'jobs:',
  '  micro-eval:',
  '    steps:',
  '      - run: npx vitest run tests/a.test.ts',
  '      - run: python3 bench/run.py',
];
const CI_YML = [...CI_STEPS, ''].join('\n');

describe('retrieval-paths on a merge commit', () => {
  let repo: string;
  let outDir: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', encoding: 'utf8' });
  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  };

  const merge = (branch: string, edit: () => void) => {
    git('checkout', '-q', '-B', branch, 'base');
    edit();
    git('add', '-A');
    git('commit', '-q', '-m', branch);
    git('checkout', '-q', '-B', `merge-${branch}`, 'base');
    git('merge', '-q', '--no-ff', '-m', `merge ${branch}`, branch);
  };

  const run = (event: string, cwd = repo) => {
    const out = join(outDir, 'github-output.txt');
    rmSync(out, { force: true });
    const stdout = execFileSync(process.execPath, [SCRIPT], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: out },
    });
    return { stdout, output: readFileSync(out, 'utf8') };
  };

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'retrieval-paths-'));
    outDir = mkdtempSync(join(tmpdir(), 'retrieval-paths-out-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Test User');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgsign', 'false');
    put('.github/workflows/ci.yml', CI_YML);
    put('package.json', '{}\n');
    put('tests/a.test.ts', "import { x } from '../src/x.js';\n");
    put('src/x.ts', 'export const x = 1;\n');
    put('docs/a.md', 'a\n');
    put('bin/hippo.js', 'export {};\n');
    put('bench/run.py', 'print(1)\n');
    put('bench/fixtures/f.json', '{}\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    git('branch', '-f', 'base');
  });
  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  });

  it('runs the micro-eval on every event that is not a PR', () => {
    expect(run('push').output).toBe('retrieval=true\n');
    expect(run('schedule').output).toBe('retrieval=true\n');
  });

  it('skips it on a PR that changes only a doc', () => {
    merge('docs-only', () => put('docs/a.md', 'b\n'));
    const { stdout, output } = run('pull_request');
    expect(output).toBe('retrieval=false\n');
    expect(stdout).toContain('no changed file is in the trace');
  });

  it('runs it on a PR that changes a file the trace holds', () => {
    merge('edits-trace', () => put('src/x.ts', 'export const x = 2;\n'));
    const { stdout, output } = run('pull_request');
    expect(output).toBe('retrieval=true\n');
    expect(stdout).toContain('src/x.ts is in the micro-eval trace');
  });

  it('runs it on a PR that adds a file beside the traced ones', () => {
    merge('adds-beside', () => put('src/y.ts', 'export const y = 1;\n'));
    expect(run('pull_request').stdout).toContain('src/y.ts is added in a traced folder');
  });

  it('runs it on a PR that deletes the whole folder of fixtures the script reads', () => {
    merge('drops-fixtures', () => rmSync(join(repo, 'bench/fixtures'), { recursive: true }));
    const { stdout, output } = run('pull_request');
    expect(output).toBe('retrieval=true\n');
    expect(stdout).toContain('bench/fixtures/f.json was in the micro-eval trace before this PR');
  });

  it('runs it when ci.yml gains a command the trace cannot follow', () => {
    merge('untraced', () =>
      put('.github/workflows/ci.yml', [...CI_STEPS, '      - run: bash tools/more.sh', ''].join('\n')),
    );
    expect(run('pull_request').stdout).toContain('micro-eval runs "bash tools/more.sh", which the trace cannot follow');
  });

  it('runs it, with a warning, when the diff cannot be read', () => {
    const bare = mkdtempSync(join(tmpdir(), 'retrieval-paths-bare-'));
    try {
      const { stdout, output } = run('pull_request', bare);
      expect(output).toBe('retrieval=true\n');
      expect(stdout).toContain('::warning::paths: could not read the diff or a trace');
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});
