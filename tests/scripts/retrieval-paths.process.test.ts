import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const SCRIPT = resolve('scripts/ci/retrieval-paths.mjs');
const FILES_A_TRACE_MISSES = ['ui/package.json', 'bench/shared.json', 'VERSION'];

describe('retrieval-paths on a PR commit', () => {
  let repo: string;
  let outDir: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', encoding: 'utf8' });
  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  };

  const commit = (edit: () => void) => {
    git('reset', '-q', '--hard', 'base');
    edit();
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'pr');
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
    put('package.json', '{}\n');
    put('src/x.ts', 'export const x = 1;\n');
    put('docs/a.md', 'a\n');
    put('docs/data.json', '{}\n');
    put('README.md', 'a\n');
    put('changelog.d/a.md', 'a\n');
    put('website/index.html', 'a\n');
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

  it('reads a merge commit against its first parent, as a PR checkout is built', () => {
    git('checkout', '-q', '-B', 'feature', 'base');
    put('docs/a.md', 'feature\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'feature');
    git('checkout', '-q', '-B', 'merged', 'base');
    git('merge', '-q', '--no-ff', '-m', 'merge feature', 'feature');
    expect(run('pull_request').stdout).toContain('all 1 changed files are on the skip list');
  });

  it('skips it on a PR that changes only docs, a changelog fragment, a root markdown file or the website', () => {
    commit(() => {
      put('docs/a.md', 'b\n');
      put('docs/new/deep/b.md', 'b\n');
      put('changelog.d/b.md', 'b\n');
      put('README.md', 'b\n');
      put('website/index.html', 'b\n');
    });
    const { stdout, output } = run('pull_request');
    expect(output).toBe('retrieval=false\n');
    expect(stdout).toContain('all 5 changed files are on the skip list');
  });

  it.each(FILES_A_TRACE_MISSES)(
    'runs it on a PR that changes only %s, which no static trace can be sure to see',
    (file) => {
      commit(() => put(file, 'changed\n'));
      const { stdout, output } = run('pull_request');
      expect(output).toBe('retrieval=true\n');
      expect(stdout).toContain(`${file} is not on the skip list`);
    },
  );

  it('runs it on a PR that changes a doc and a source file, or a data file under docs', () => {
    commit(() => {
      put('docs/a.md', 'c\n');
      put('src/x.ts', 'export const x = 2;\n');
    });
    expect(run('pull_request').output).toBe('retrieval=true\n');
    commit(() => put('docs/data.json', '{"a":1}\n'));
    expect(run('pull_request').stdout).toContain('docs/data.json is not on the skip list');
  });

  it('runs it on a PR that moves a source file into docs, or deletes one', () => {
    commit(() => {
      rmSync(join(repo, 'src/x.ts'));
      put('docs/x.md', 'export const x = 1;\n');
    });
    expect(run('pull_request').stdout).toContain('src/x.ts is not on the skip list');
    commit(() => rmSync(join(repo, 'src/x.ts')));
    expect(run('pull_request').output).toBe('retrieval=true\n');
  });

  it('runs it on a PR whose diff names no file', () => {
    commit(() => undefined);
    const { stdout, output } = run('pull_request');
    expect(output).toBe('retrieval=true\n');
    expect(stdout).toContain('the diff names no file');
  });

  it('runs it, with a warning, when the diff cannot be read', () => {
    const bare = mkdtempSync(join(tmpdir(), 'retrieval-paths-bare-'));
    try {
      const { stdout, output } = run('pull_request', bare);
      expect(output).toBe('retrieval=true\n');
      expect(stdout).toContain('::warning::paths: could not read the diff');
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe('the paths job in ci.yml', () => {
  it('needs no npm install: its scripts import only node built-ins and each other', () => {
    const specifiers = ['retrieval-paths.mjs', 'skip-paths.mjs'].flatMap((name) =>
      [...readFileSync(`scripts/ci/${name}`, 'utf8').matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]),
    );
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((spec) => !spec?.startsWith('node:') && !spec?.startsWith('./'))).toEqual([]);
  });
});
