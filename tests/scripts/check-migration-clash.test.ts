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

  it('gh_offline_skips', () => {
    for (const err of [
      { code: 'ETIMEDOUT' },
      { code: 'ENOTFOUND' },
      { stderr: 'error connecting to api.github.com' },
      { stderr: 'could not resolve host: api.github.com' },
    ]) {
      expect(ghSkipReason(err)).toBe('gh cannot reach GitHub');
    }
  });

  it('gh_transient_skips', () => {
    expect(ghSkipReason({ status: 1, stderr: 'HTTP 502: Bad Gateway (https://api.github.com/graphql)' })).toBe(
      'gh cannot reach GitHub',
    );
    expect(ghSkipReason({ status: 1, stderr: 'API rate limit exceeded for user' })).toBe('gh cannot reach GitHub');
    expect(
      ghSkipReason({ status: 1, stderr: 'Post "https://api.github.com/graphql": net/http: TLS handshake timeout' }),
    ).toBe('gh cannot reach GitHub');
  });

  it('gh_other_error_fails', () => {
    expect(ghSkipReason({ status: 1, stderr: 'Unknown JSON field: "filez"' })).toBeNull();
  });
});
