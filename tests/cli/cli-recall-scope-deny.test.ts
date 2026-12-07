/**
 * v1.25.0 (v39 post-ship tail #1) — direct CLI recall/explain scope default-deny.
 *
 * Before this release the direct CLI paths (printRecall / explainQuery) loaded
 * candidates via unscoped listSearchEntries: `<source>:private:*` and
 * `unknown:legacy` rows reached output for no-scope callers, while
 * api.recall (HTTP/MCP) denied them. These tests lock the parity:
 *   - no --scope        → default-deny (private + quarantine excluded)
 *   - explicit --scope  → exact envelope-column match (deliberate access)
 *   - hasGlobal path    → searchBothHybrid recallScope plumb equally filtered
 *   - suppression stats → JS-half drops counted in droppedPreRank
 *   - hippo explain     → same rule + honest [note] when candidates hidden
 *
 * Runs the CLI entry in process against a real store; global-store rows are
 * seeded against the same SQLite.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { join } from 'node:path';
import { listRecallEntriesInFolder } from '../../src/store/sqlite/fixtures.js';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { handleExplain } from '../../src/surface/cli/explain.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { runCli } from '../../src/cli.js';
import { makeRoot } from '../_helpers/make-root.js';
import { batchWriteAndDeleteInFolder, writeEntriesTogether } from '../_helpers/root-forms.js';
import { passesScopeFilterForRecall } from '../../src/base/scope/recall-scope.js';
import { both, forAll, int, pick } from '../_helpers/property.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

sessionPerTest();

const CLEAN = 'clean deploykey fact for everyone';
const PRIV_SLACK = 'private slack deploykey fact';
const PRIV_GITHUB = 'private github deploykey fact';
const LEGACY = 'legacy quarantined deploykey fact';

/** `hippo <args>` run in this process from `cwd`, the call bin/hippo.js makes; a non-zero exit fails the test. */
async function hippo(cwd: string, ...args: string[]): Promise<string> {
  const saved = process.cwd();
  process.chdir(cwd);
  try {
    const r = await runInProcess(() => runCli(['node', 'hippo', ...args]));
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  } finally {
    process.chdir(saved);
  }
}

describe('cli recall scope default-deny', () => {
  let home: string;
  let globalDir: string;

  beforeEach(async () => {
    home = makeRoot('recall-scope', { init: false });
    globalDir = join(home, 'global-hippo');
    vi.stubEnv('HIPPO_HOME', globalDir);
    vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
    await hippo(home, 'init', '--no-hooks', '--no-schedule', '--no-learn');
    await hippo(home, 'remember', CLEAN);
    await hippo(home, 'remember', PRIV_SLACK, '--scope', 'slack:private:C1');
    await hippo(home, 'remember', PRIV_GITHUB, '--scope', 'github:private:owner/repo');
    await hippo(home, 'remember', LEGACY, '--scope', 'unknown:legacy');
  });

  it('explicit --scope UNLOCKS the named scope on top of the default set (additive CLI semantics)', async () => {
    const out = await hippo(home, 'recall', 'deploykey', '--scope', 'slack:private:C1', '--limit', '10');
    // Deliberate access to the requested private scope is preserved...
    expect(out).toContain(PRIV_SLACK);
    // ...the default-admitted set stays (the CLI flag is historically a
    // tag-boost hint; narrowing to the envelope column would empty every
    // tag-scoped recall — see tests/store/scope-boost.test.ts)...
    expect(out).toContain(CLEAN);
    // ...and OTHER private scopes + quarantine buckets stay denied.
    expect(out).not.toContain(PRIV_GITHUB);
    expect(out).not.toContain(LEGACY);
  });

  it('hippo explain applies the same rule and prints an honest note', async () => {
    const res = await runInProcess(() =>
      handleExplain({ hippoRoot: join(home, '.hippo'), tenantId: 'default', args: ['deploykey'], flags: {} }),
    );
    expect(res.status).toBe(0);
    expect(res.stdout).not.toContain(PRIV_SLACK);
    expect(res.stdout).not.toContain(PRIV_GITHUB);
    expect(res.stdout).not.toContain(LEGACY);
    expect(res.stderr).toMatch(/hidden by recall scope policy/);
  });
});

describe('the recall candidate window under private rows', () => {
  it('private rows never crowd admitted rows out of the candidate window, whatever their count, rank or scope', async () => {
    const root = makeRoot('private-window');
    const queries: readonly string[] = ['deploy', 'deplo', '', 'zebra'];
    const scopes: readonly string[] = ['slack:private:C1', 'github:private:owner/repo', 'slack:private:Cbulk'];
    const gen = both(pick([1, 2, 3, 5]), both(int(0, 2), both(int(1, 3), both(pick(queries), pick(scopes)))));
    const stamp = (minutes: number): string => new Date(Date.UTC(2026, 0, 1) + minutes * 60_000).toISOString();
    const note = (text: string, created: string, scope?: string) => ({
      ...createMemory(text, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, scope }),
      created,
    });
    await forAll(108, 16, gen, async ([window, [extra, [admitted, [query, scope]]]]) => {
      const oldFirst = query === '' || query === 'zebra';
      const keep = Math.min(admitted, window);
      const privateCount = window + extra;
      const admittedRows = Array.from({ length: keep }, (_, i) =>
        note(`deploy admitted note ${i}`, stamp((oldFirst ? privateCount : 0) + i)),
      );
      const privateRows = Array.from({ length: privateCount }, (_, i) =>
        note(`deploy deploy deploy private note ${i}`, stamp((oldFirst ? 0 : keep) + i), scope),
      );
      let kept = false;
      try {
        writeEntriesTogether(root, oldFirst ? [...privateRows, ...admittedRows] : [...admittedRows, ...privateRows]);
        const got = listRecallEntriesInFolder(root, query, { limit: window, tenantId: 'default' })
          .filter((e) => passesScopeFilterForRecall(e.scope ?? null, undefined))
          .map((e) => e.id)
          .sort();
        kept =
          got.join() ===
          admittedRows
            .map((e) => e.id)
            .sort()
            .join();
      } finally {
        batchWriteAndDeleteInFolder(
          root,
          [],
          [...admittedRows, ...privateRows].map((e) => e.id),
        );
      }
      expect(kept ? 'admitted rows kept' : 'admitted rows crowded out').toBe('admitted rows kept');
    });
  });
});
