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
import { writeFileSync } from 'node:fs';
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
import { initTestStore } from '../_helpers/store-template.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { writeEntry } = sessionPerTest();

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

  it('no-scope recall denies private and quarantine rows', async () => {
    const out = await hippo(home, 'recall', 'deploykey', '--limit', '10');
    expect(out).toContain(CLEAN);
    expect(out).not.toContain(PRIV_SLACK);
    expect(out).not.toContain(PRIV_GITHUB);
    expect(out).not.toContain(LEGACY);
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

  it('JSON output excludes denied rows pre-candidate (SQL predicate before the window)', async () => {
    const raw = await hippo(home, 'recall', 'deploykey', '--json', '--limit', '10');
    // SAFETY: `hippo recall --json` on this CLI always prints the recall-result
    // envelope with `results` and `suppressionSummary` fields, per src/cli.ts.
    const parsed = JSON.parse(raw) as {
      results: Array<{ content?: string; entry?: { content?: string } }>;
      suppressionSummary: { totalCandidates: number; droppedPreRank: number };
    };
    const text = JSON.stringify(parsed.results);
    expect(text).not.toContain(PRIV_SLACK);
    expect(text).not.toContain(PRIV_GITHUB);
    expect(text).not.toContain(LEGACY);
    // v1.12.13 accounting convention: SQL-excluded rows (quarantine + the
    // v1.25.0 pre-window ':private:' exclusion) are pre-candidate — they
    // never appear in totalCandidates and are not counted as drops. Of the
    // four seeded rows matching 'deploykey', only CLEAN is a candidate.
    expect(parsed.suppressionSummary.totalCandidates).toBe(1);
    expect(parsed.suppressionSummary.droppedPreRank).toBe(0);
  });

  it('hasGlobal path (searchBothHybrid recallScope) filters global-store rows equally', async () => {
    initTestStore(globalDir);
    writeEntry(globalDir, createMemory('global clean deploykey note', { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }));
    writeEntry(
      globalDir,
      createMemory('global private deploykey note', {
        baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
        scope: 'slack:private:CG',
      }),
    );

    const out = await hippo(home, 'recall', 'deploykey', '--limit', '10');
    expect(out).toContain('global clean deploykey note');
    expect(out).not.toContain('global private deploykey note');
    expect(out).not.toContain(PRIV_SLACK);
  });

  it('hasGlobal path: explicit --scope additively unlocks the requested private scope on the GLOBAL store too', async () => {
    // independent-review-critic round 1 med: the additive unlock was only
    // covered on the local-only path.
    initTestStore(globalDir);
    writeEntry(globalDir, createMemory('global clean deploykey note', { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }));
    writeEntry(
      globalDir,
      createMemory('global private deploykey note', {
        baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
        scope: 'slack:private:CG',
      }),
    );

    const out = await hippo(home, 'recall', 'deploykey', '--scope', 'slack:private:CG', '--limit', '10');
    expect(out).toContain('global private deploykey note');
    expect(out).toContain('global clean deploykey note');
    // Non-requested private scopes stay denied on both stores.
    expect(out).not.toContain(PRIV_SLACK);
    expect(out).not.toContain(PRIV_GITHUB);
  });

  it('private rows cannot starve admitted rows out of the SQL candidate window', async () => {
    // 220 matching private rows > the 200-row default window. Pre-fix, the
    // window filled with private rows in SQL and the JS filter then emptied
    // it, so the one admitted row never surfaced. The SQL pre-window
    // NOT LIKE '%:private:%' exclusion keeps the window for admitted rows.
    const hippoDir = join(home, '.hippo');
    const filler = Array.from({ length: 220 }, (_, i) =>
      createMemory(`windowstarve private filler row number ${i}`, {
        baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
        scope: 'slack:private:Cbulk',
      }),
    );
    writeEntriesTogether(hippoDir, [
      ...filler,
      createMemory('windowstarve admitted public row', { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }),
    ]);

    const entries = listRecallEntriesInFolder(hippoDir, 'windowstarve', { tenantId: 'default' });
    const contents = entries.map((e) => e.content);
    expect(contents).toContain('windowstarve admitted public row');
    expect(contents.some((c) => c.includes('private filler'))).toBe(false);

    // End-to-end through the CLI for belt and braces.
    const out = await hippo(home, 'recall', 'windowstarve', '--limit', '10');
    expect(out).toContain('windowstarve admitted public row');
    expect(out).not.toContain('private filler');
  });

  it('--multihop puts the memory of the named scope first, as recall without it does', async () => {
    await hippo(home, 'remember', 'rollback runbook lives in the wiki', '--scope', 'alpha');
    await hippo(home, 'remember', 'rollback runbook lives in the repo', '--scope', 'beta');
    for (const [scope, place] of [
      ['alpha', 'wiki'],
      ['beta', 'repo'],
    ]) {
      const out = await hippo(home, 'recall', 'rollback runbook', '--multihop', '--scope', scope, '--limit', '1');
      expect(out).toContain(`rollback runbook lives in the ${place}`);
    }
  });

  it('hippo explain ranks what recall ranks: the global store of a folder with none, and by multihop', async () => {
    const elsewhere = makeRoot('explain-global', { init: false });
    initTestStore(globalDir);
    writeEntry(globalDir, createMemory('releases need a signed tag', { tags: ['source:slack'] }));
    expect(await hippo(elsewhere, 'explain', 'signed tag')).toContain('releases need a signed tag');
    // SAFETY: `hippo explain --json` always prints its result envelope.
    const rows = (JSON.parse(await hippo(elsewhere, 'explain', 'signed tag', '--json')) as { results: object[] })
      .results;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveProperty('untrusted', 'connector');

    writeFileSync(join(home, '.hippo', 'config.json'), JSON.stringify({ multihop: { enabled: true } }));
    writeEntry(join(home, '.hippo'), createMemory('Priya Shah owns the ledger export', { tags: ['speaker:Priya'] }));
    writeEntry(join(home, '.hippo'), createMemory('Priya moved to the Lisbon office', { tags: ['speaker:Priya'] }));
    writeEntry(join(home, '.hippo'), createMemory('ledger ledger cleanup is weekly'));
    const ids = (raw: string): string[] =>
      // SAFETY: both verbs print rows with an id under --json.
      (JSON.parse(raw) as { results: Array<{ id: string }> }).results.map((r) => r.id);
    const asked = ['who owns the ledger export', '--json'];
    const recalled = ids(await hippo(home, 'recall', ...asked));
    expect(recalled).toHaveLength(3);
    expect(ids(await hippo(home, 'explain', ...asked))).toEqual(recalled);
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
