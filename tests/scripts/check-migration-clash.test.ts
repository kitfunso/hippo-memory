import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findClashes, ghSkipReason } from '../../scripts/checks/check-migration-clash.mjs';

const mig = (n: number): string => `src/db/migrations/v${n}.ts`;
const pr = (number: number, ...versions: number[]) => ({ number, files: versions.map((v) => ({ path: mig(v) })) });
const ON_MASTER = ['src/db/migrations/index.ts', mig(68), mig(69)];

describe('findClashes', () => {
  it('no_migration_exits_early', () => {
    expect(findClashes({ mine: [], onMaster: ON_MASTER, prs: [pr(10, 70)], own: 20 }).clashes).toEqual([]);
  });

  it('newer_pr_fails_older_passes', () => {
    const prs = [pr(10, 70), pr(20, 70)];
    expect(findClashes({ mine: [mig(70)], onMaster: ON_MASTER, prs, own: 20 }).clashes).toEqual([
      { file: mig(70), owner: 'PR #10' },
    ]);
    expect(findClashes({ mine: [mig(70)], onMaster: ON_MASTER, prs, own: 10 }).clashes).toEqual([]);
  });

  it('no_own_pr_older_open_pr_clashes', () => {
    const { clashes } = findClashes({ mine: [mig(70)], onMaster: ON_MASTER, prs: [pr(10, 70), pr(30, 70)], own: null });
    expect(clashes).toEqual([{ file: mig(70), owner: 'PR #10 and PR #30' }]);
  });

  it('file_already_on_master_clashes', () => {
    const { clashes, nextFree } = findClashes({ mine: [mig(69)], onMaster: ON_MASTER, prs: [], own: null });
    expect(clashes).toEqual([{ file: mig(69), owner: 'origin/master' }]);
    expect(nextFree).toBe(70);
  });

  it('next_free_skips_older_prs', () => {
    const prs = [pr(10, 70), pr(20, 70), pr(30, 75)];
    expect(findClashes({ mine: [mig(70)], onMaster: ON_MASTER, prs, own: 20 }).nextFree).toBe(71);
    expect(findClashes({ mine: [mig(70)], onMaster: ON_MASTER, prs, own: null }).nextFree).toBe(76);
  });
});

describe('ghSkipReason', () => {
  it('gh_missing_skips', () => {
    expect(ghSkipReason({ code: 'ENOENT', message: 'spawnSync gh ENOENT' })).toBe('gh is not installed');
  });

  it('gh_unauthenticated_skips', () => {
    expect(ghSkipReason({ status: 4, stderr: '' })).toBe('gh is not logged in');
    expect(ghSkipReason({ status: 1, stderr: 'You are not logged in to any GitHub hosts. Run gh auth login' })).toBe(
      'gh is not logged in',
    );
  });

  it('gh_any_failure_skips', () => {
    for (const [err, text] of [
      [{ code: 'ETIMEDOUT', message: 'spawnSync gh ETIMEDOUT' }, 'spawnSync gh ETIMEDOUT'],
      [{ stderr: 'error connecting to api.github.com' }, 'error connecting to api.github.com'],
      [{ status: 1, stderr: 'HTTP 502: Bad Gateway (https://api.github.com/graphql)' }, 'HTTP 502: Bad Gateway'],
      [{ status: 1, stderr: 'API rate limit exceeded for user' }, 'API rate limit exceeded'],
      [
        { status: 1, stderr: 'Post "https://api.github.com/graphql": net/http: TLS handshake timeout' },
        'net/http: TLS handshake timeout',
      ],
      [
        {
          status: 1,
          stderr:
            'read tcp 10.0.0.2:5000->140.82.121.6:443: wsarecv: An existing connection was forcibly closed by the remote host.',
        },
        'wsarecv: An existing connection was forcibly closed by the remote host.',
      ],
      [{ status: 1, stderr: 'unexpected EOF' }, 'unexpected EOF'],
      [{ status: 1, stderr: 'unknown flag: --nope' }, 'unknown flag: --nope'],
    ] as const) {
      const reason = ghSkipReason(err);
      expect(reason).toMatch(/^gh failed: /);
      expect(reason).toContain(text);
    }
  });

  it('gh_failure_reason_is_first_line_cut_to_160', () => {
    expect(ghSkipReason({ status: 1, stderr: '\n  first line  \nsecond line' })).toBe('gh failed: first line');
    expect(ghSkipReason({ status: 1, stderr: '', message: 'Command failed: gh pr list' })).toBe(
      'gh failed: Command failed: gh pr list',
    );
    expect(ghSkipReason({ status: 1, stderr: 'x'.repeat(300) })).toBe(`gh failed: ${'x'.repeat(160)}`);
  });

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
