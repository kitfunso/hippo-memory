import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'size', 'count.mjs');
const LOCAL_GIT_ENV = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);

function withoutLocalGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of LOCAL_GIT_ENV) delete env[name];
  return env;
}

describe('scripts/size/count.mjs', () => {
  let repo: string;
  let decoys: string;
  const git = (args: string[], input?: string) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', input, env: withoutLocalGitEnv() });
  const count = (...args: string[]): string =>
    execFileSync(process.execPath, [SCRIPT, '--repo', repo, ...args], { encoding: 'utf8' });
  const put = (file: string, text: string): void => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  };
  const conflicted = (): void => {
    git(['init', '-q']);
    put('src/a.ts', 'const a = 1;\nconst b = 2;\n');
    const blob = git(['hash-object', '-w', 'src/a.ts']).trim();
    git(['update-index', '--index-info'], [1, 2, 3].map((stage) => `100644 ${blob} ${stage}\tsrc/a.ts\n`).join(''));
    expect(git(['ls-files', '-z']).split('\0').filter(Boolean)).toHaveLength(3);
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'size-count-'));
    decoys = mkdtempSync(join(tmpdir(), 'size-count-decoy-'));
  });
  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(decoys, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('counts the path once although the index lists it once per stage', () => {
    conflicted();
    expect(JSON.parse(count('--json'))).toMatchObject({ code_total: 2, code: { src: 2 } });
  });

  it("leaves the caller's GIT_DIR and GIT_INDEX_FILE alone", () => {
    conflicted();
    const index = join(decoys, 'index');
    const gitDir = join(decoys, 'git-dir');
    vi.stubEnv('GIT_INDEX_FILE', index);
    vi.stubEnv('GIT_DIR', gitDir);
    expect(JSON.parse(count('--json'))).toMatchObject({ code_total: 2 });
    expect(existsSync(index)).toBe(false);
    expect(existsSync(gitDir)).toBe(false);
  });

  it('counts the files of a commit with --rev, whatever the worktree holds since', () => {
    git(['init', '-q']);
    put('src/a.ts', 'const a = 1;\n// a note\nconst b = 2;\n');
    put('scripts/c.py', '# a note\nx = 1\n');
    put('docs/d.ts', 'const d = 1;\n');
    git(['add', '-A']);
    git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'x']);
    put('src/a.ts', 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    put('src/new.ts', 'const n = 1;\n');
    expect(JSON.parse(count('--rev', 'HEAD', '--json'))).toEqual({
      rev: 'HEAD',
      code: { src: 2, scripts: 1 },
      code_total: 3,
      code_by_ext: { ts: 2, py: 1 },
    });
  });

  it('prints one line per area in a fixed order, then the total, with thousands grouped', () => {
    git(['init', '-q']);
    put('src/big.ts', 'x;\n'.repeat(1234));
    put('tests/t.test.ts', 'a;\n');
    put('other.ts', 'b;\n');
    git(['add', '-A']);
    expect(count()).toBe(
      [
        'tests                       1',
        'src                     1,234',
        'other                       1',
        'total                   1,236',
        '',
      ].join('\n'),
    );
  });
});
