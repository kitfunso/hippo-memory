import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('ghSkipReason end to end', () => {
  it('gh_failure_in_main_skips', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clash-main-'));
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], {
        cwd: dir,
        encoding: 'utf8',
      });
    try {
      git('init');
      writeFileSync(join(dir, 'a.txt'), 'a');
      git('add', '.');
      git('commit', '-m', 'base');
      git('update-ref', 'refs/remotes/origin/master', 'HEAD');
      git('checkout', '-b', 'feat/x');
      mkdirSync(join(dir, 'src/db/migrations'), { recursive: true });
      writeFileSync(join(dir, 'src/db/migrations/v99.ts'), 'export {};');
      git('add', '.');
      git('commit', '-m', 'add v99');

      // node as gh rejects the `pr list` arguments, which is a gh failure.
      const run = spawnSync(
        process.execPath,
        [fileURLToPath(new URL('../../scripts/checks/check-migration-clash.mjs', import.meta.url))],
        {
          cwd: dir,
          env: { ...process.env, CLASH_CHECK_GH: process.execPath },
          encoding: 'utf8',
          timeout: 30_000,
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain('check-migration-clash: skipped, gh failed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
