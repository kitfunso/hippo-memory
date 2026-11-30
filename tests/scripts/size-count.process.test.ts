import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'size', 'count.mjs');

describe('scripts/size/count.mjs on a worktree with a conflicted path', () => {
  let repo: string;
  const git = (args: string[], input?: string) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', input });

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'size-count-'));
    git(['init', '-q']);
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('counts the path once although the index lists it once per stage', () => {
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'src', 'a.ts'), 'const a = 1;\nconst b = 2;\n');
    const blob = git(['hash-object', '-w', 'src/a.ts']).trim();
    git(['update-index', '--index-info'], [1, 2, 3].map((stage) => `100644 ${blob} ${stage}\tsrc/a.ts\n`).join(''));
    expect(git(['ls-files', '-z']).split('\0').filter(Boolean)).toHaveLength(3);
    const out = execFileSync(process.execPath, [SCRIPT, '--repo', repo, '--json'], { encoding: 'utf8' });
    expect(JSON.parse(out)).toMatchObject({ code_total: 2, code: { src: 2 } });
  });
});
