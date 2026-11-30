import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'size', 'count.mjs');
const LOCAL_GIT_ENV = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);

function withoutLocalGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of LOCAL_GIT_ENV) delete env[name];
  return env;
}

describe('scripts/size/count.mjs on a worktree with a conflicted path', () => {
  let repo: string;
  let decoys: string;
  const git = (args: string[], input?: string) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', input, env: withoutLocalGitEnv() });
  const countConflicted = () => {
    git(['init', '-q']);
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'src', 'a.ts'), 'const a = 1;\nconst b = 2;\n');
    const blob = git(['hash-object', '-w', 'src/a.ts']).trim();
    git(['update-index', '--index-info'], [1, 2, 3].map((stage) => `100644 ${blob} ${stage}\tsrc/a.ts\n`).join(''));
    expect(git(['ls-files', '-z']).split('\0').filter(Boolean)).toHaveLength(3);
    const out = execFileSync(process.execPath, [SCRIPT, '--repo', repo, '--json'], {
      encoding: 'utf8',
      env: withoutLocalGitEnv(),
    });
    return JSON.parse(out);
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
    expect(countConflicted()).toMatchObject({ code_total: 2, code: { src: 2 } });
  });

  it("leaves the caller's GIT_DIR and GIT_INDEX_FILE alone", () => {
    const index = join(decoys, 'index');
    const gitDir = join(decoys, 'git-dir');
    vi.stubEnv('GIT_INDEX_FILE', index);
    vi.stubEnv('GIT_DIR', gitDir);
    expect(countConflicted()).toMatchObject({ code_total: 2 });
    expect(existsSync(index)).toBe(false);
    expect(existsSync(gitDir)).toBe(false);
  });
});
