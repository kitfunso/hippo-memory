import { storeFilesOf } from '../_helpers/env-global-opens.js';
import type { StoreFiles } from '../../src/store/sqlite/runtime/open.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROTECTED_ROWS as protect } from '../../src/base/memory/memory-audit.js';
import { takenOver } from '../../src/base/memory/keep-rules.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { getMeta, setMeta } from '../../src/db/meta.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { makeRoot } from '../_helpers/make-root.js';
import { countMatching, recordStatementsAsync } from '../_helpers/count-statements.js';
import {
  repairAutomaticMemories,
  repairQualityOnce as repairStoreOnce,
  writeEntry,
  loadAllEntries,
} from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { arr, both, forAll, pick } from '../_helpers/property.js';
import { mergedText } from '../../src/base/util/same-text.js';
import { insertDormantRow } from '../../src/store/sqlite/dormant/dormant-rows.js';
import { onHandle } from '../_helpers/test-session.js';
import { dormantRestore, forget, supersede } from '../../src/api/index.js';
import { apiCtx } from '../_helpers/api-ctx.js';

const CUT = 'Found local migration files to be';
const DOUBTFUL = 'When CI fails we retry once';
const BOLD_CUT = '** Never backfill them';
const ASIDE_CUT = 'finished), which strongly suggests the plugin is the client';

function seed(store: string, content: string, extra: Partial<MemoryEntry> = {}): MemoryEntry {
  const entry = {
    ...createMemory(content, { source: 'capture', confidence: 'observed', layer: Layer.Episodic }),
    ...extra,
  };
  writeEntry(store, entry);
  return entry;
}
const ids = (store: string) =>
  loadAllEntries(store, 'default')
    .map((entry) => entry.id)
    .sort();
const repairQualityOnce = (files: StoreFiles, tenantId: string) => repairStoreOnce(files, tenantId, protect);
function flag(store: string, key = 'quality_repair_gate'): string {
  const db = new DatabaseSync(join(store, 'hippo.db'));
  try {
    return getMeta(db, key);
  } finally {
    db.close();
  }
}
function markOldGate(store: string): void {
  const db = new DatabaseSync(join(store, 'hippo.db'));
  try {
    setMeta(db, 'quality_repair_auto', '1');
  } finally {
    db.close();
  }
}

describe('repairQualityOnce', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('quality-once');
  });

  it("sets aside certain defects on the first run only, and never a person's words", async () => {
    const bad = seed(root, CUT);
    const person = seed(root, CUT, { source: 'cli' });
    const first = await repairQualityOnce(storeFilesOf(root), 'default');
    expect(first?.appliedIds).toEqual([bad.id]);
    expect(existsSync(first!.backup!)).toBe(true);
    expect(ids(root)).toEqual([person.id]);
    expect(flag(root)).toBe('3');
    expect(flag(root, 'quality_repair_auto')).toBe('1');

    const later = seed(root, CUT);
    expect(await repairQualityOnce(storeFilesOf(root), 'default')).toBeNull();
    expect(ids(root)).toEqual([person.id, later.id].sort());
  });

  it('reads the tenant once per plan, and under its lock the apply reads only the rows it moves', async () => {
    seed(root, CUT);
    const tenantPage = /FROM memories WHERE \(1\) AND tenant_id = \? ORDER BY created/;
    const preview = await recordStatementsAsync(
      async () => await repairAutomaticMemories(storeFilesOf(root), { tenantId: 'default', protect }),
    );
    expect(countMatching(preview.statements, tenantPage)).toBe(1);
    const { statements } = await recordStatementsAsync(
      async () => await repairAutomaticMemories(storeFilesOf(root), { tenantId: 'default', protect, apply: true }),
    );
    const locked = statements.slice(statements.indexOf('BEGIN IMMEDIATE'));
    expect(countMatching(statements, tenantPage)).toBe(1);
    expect(statements).toContain('BEGIN IMMEDIATE');
    expect(countMatching(locked, tenantPage)).toBe(0);
    expect(countMatching(locked, /FROM memories WHERE id IN \(SELECT value FROM json_each\(\?\)\)/)).toBeGreaterThan(0);
  });

  it('marks a clean store done without a backup', async () => {
    seed(
      root,
      'Keep test schema setup outside production migrations because production applies every sorted migration.',
    );
    expect(await repairQualityOnce(storeFilesOf(root), 'default')).toMatchObject({ appliedIds: [], backup: null });
    expect(existsSync(join(root, 'backups'))).toBe(false);
    expect(flag(root)).toBe('3');
    expect(flag(root, 'quality_repair_auto')).toBe('1');
  });

  it('runs once more on a store only an older gate marked, and keeps a pinned cut row', async () => {
    const cut = seed(root, BOLD_CUT);
    const pinned = seed(root, ASIDE_CUT, { pinned: true });
    markOldGate(root);
    expect(flag(root)).toBe('');

    const again = await repairQualityOnce(storeFilesOf(root), 'default');
    expect(again?.appliedIds).toEqual([cut.id]);
    expect(again?.issues.find((issue) => issue.id === pinned.id)).toMatchObject({
      disposition: 'protected',
      protection: 'pinned',
    });
    expect(ids(root)).toEqual([pinned.id]);
    expect(flag(root)).toBe('3');
    expect(flag(root, 'quality_repair_auto')).toBe('1');

    seed(root, BOLD_CUT);
    expect(await repairQualityOnce(storeFilesOf(root), 'default')).toBeNull();
  });

  it('sets aside each unpinned cut row once on a store an older gate or no gate marked', async () => {
    const CLEAN =
      'Keep test schema setup outside production migrations because production applies every sorted migration.';
    const rows = arr(both(pick([CUT, BOLD_CUT, ASIDE_CUT, DOUBTFUL, CLEAN]), pick([false, true])), 1, 4);
    await forAll(0x3503, 8, both(rows, pick([false, true])), async ([seeded, olderGate]) => {
      const store = makeRoot('quality-once-prop');
      const cut = seeded
        .map(([content, pinned]) => ({ entry: seed(store, content, { pinned }), content, pinned }))
        .filter(({ content, pinned }) => !pinned && [CUT, BOLD_CUT, ASIDE_CUT].includes(content))
        .map(({ entry }) => entry.id);
      if (olderGate) markOldGate(store);
      const first = await repairQualityOnce(storeFilesOf(store), 'default');
      const second = await repairQualityOnce(storeFilesOf(store), 'default');
      expect({ setAside: first && [...first.appliedIds].sort(), second }).toEqual({
        setAside: cut.sort(),
        second: null,
      });
    });
  });

  // The failed repair waits out the 5 s lock wait on the held write lock, which is the default test limit.
  it('leaves the store unmarked when the repair fails, so the next run tries again', async () => {
    const bad = seed(root, CUT);
    const holder = new DatabaseSync(join(root, 'hippo.db'));
    holder.exec('BEGIN IMMEDIATE');
    try {
      await expect(repairQualityOnce(storeFilesOf(root), 'default')).rejects.toThrow();
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
    }
    expect(flag(root)).toBe('');
    expect((await repairQualityOnce(storeFilesOf(root), 'default'))?.appliedIds).toEqual([bad.id]);
  }, 30_000);

  it('leaves a store whose schema it cannot repair unmarked', async () => {
    const bad = seed(root, CUT);
    const db = new DatabaseSync(join(root, 'hippo.db'));
    try {
      db.exec('DROP TABLE audit_log');
    } finally {
      db.close();
    }
    expect(await repairQualityOnce(storeFilesOf(root), 'default')).toMatchObject({ supported: false, appliedIds: [] });
    expect(flag(root)).toBe('');
    expect(ids(root)).toEqual([bad.id]);
  });
});

describe('audit repair', () => {
  const CERTAIN = [CUT, BOLD_CUT, ASIDE_CUT];
  const CLEAN =
    'Keep test schema setup outside production migrations because production applies every sorted migration.';
  const preview = async (store: string) =>
    (await repairAutomaticMemories(storeFilesOf(store), { tenantId: 'default', protect })).issues;

  it('sets a derived bundle aside only when every part has a certain defect and every parent is automatic', async () => {
    const gen = both(arr(pick(CERTAIN), 1, 3), both(pick([DOUBTFUL, CLEAN]), pick(['cli', 'gone'])));
    await forAll(0x6606, 4, gen, async ([parts, [weak, person]]) => {
      const store = makeRoot('quality-bundle');
      const parent = (source: string): string =>
        source === 'gone' ? 'mem_gone_parent' : seed(store, CLEAN, { source }).id;
      const automatic = [parent('capture'), parent('capture')];
      const bundle = (texts: readonly string[], parents: string[]): string =>
        seed(store, mergedText('[Consolidated from 2 related memories, newest first]', texts), {
          source: 'consolidation',
          layer: Layer.Semantic,
          parents,
        }).id;
      const expected = new Map([
        [bundle(parts, automatic), 'set-aside'],
        [bundle([...parts, weak], automatic), 'review'],
        [bundle(parts, [...automatic, parent(person)]), 'review'],
      ]);
      const issues = await preview(store);
      const judged = [...expected.keys()].map((id) => issues.find((issue) => issue.id === id)?.disposition);
      expect(judged).toEqual([...expected.values()]);
    });
  });

  it('keeps a fact that opens on an outcome word, and sets a line of activity aside', async () => {
    const store = makeRoot('quality-outcome');
    const facts = [
      'Failed webhook deliveries retry five times',
      'Deleted users keep their invoices',
      'Completed orders send a receipt email',
      'Successful logins reset the counter',
    ];
    const activity = ['Updated tests and docs', 'Deleted files successfully', 'Updated dependencies across packages'];
    for (const text of facts) seed(store, text);
    const noise = activity.map((text) => seed(store, text).id);
    expect((await preview(store)).map((issue) => issue.id).sort()).toEqual(noise.sort());
  });

  it('a memory restored after it was set aside comes back verified, so the next repair leaves it alone', async () => {
    const rows = arr(both(pick(CERTAIN), pick(['observed', 'inferred'] as const)), 1, 3);
    await forAll(0x6707, 3, rows, async (drawn) => {
      const store = makeRoot('quality-restore');
      const seeded = drawn.map(([content, confidence]) => seed(store, content, { confidence }).id);
      const apply = async () =>
        (await repairAutomaticMemories(storeFilesOf(store), { tenantId: 'default', protect, apply: true })).appliedIds;
      const first = await apply();
      const restored: MemoryEntry[] = [];
      for (const id of first) restored.push(await dormantRestore(apiCtx(store), id));
      expect({
        first: [...first].sort(),
        confidence: restored.map((entry) => entry.confidence),
        again: await apply(),
      }).toEqual({ first: [...seeded].sort(), confidence: seeded.map(() => 'verified'), again: [] });
    });
  });

  it.each([
    ['a forgotten replacement leaves the restored memory in recall', true],
    ['a live replacement keeps the restored memory hidden', false],
  ])('%s', async (_name, gone) => {
    const store = makeRoot('restore-replaced');
    const old = seed(store, CUT, { confidence: 'observed' });
    const { newId } = await supersede(apiCtx(store), old.id, 'The staging port is 6000');
    const replaced = loadAllEntries(store, 'default').find((entry) => entry.id === old.id)!;
    onHandle(store, (db) => {
      insertDormantRow(db, { entry: replaced, strength: 0.01, reason: 'decay', dormantAt: replaced.created });
      db.prepare('DELETE FROM memories WHERE id = ?').run(old.id);
    });
    if (gone) await forget(apiCtx(store), newId);

    expect((await dormantRestore(apiCtx(store), old.id)).supersededBy).toBe(gone ? null : newId);
  });

  it.each([
    ['verified', 'capture', false],
    ['observed', 'capture', true],
    ['inferred', 'capture', true],
    ['stale', 'capture', true],
    ['verified', 'cli', false],
    ['observed', 'cli', false],
    ['inferred', 'cli', false],
    ['stale', 'cli', false],
  ] as const)('a %s row from %s with a certain defect is set aside: %s', async (confidence, source, goes) => {
    const store = makeRoot('quality-tiers');
    const row = seed(store, CUT, { confidence, source });
    const done = await repairAutomaticMemories(storeFilesOf(store), { tenantId: 'default', protect, apply: true });
    expect(done.appliedIds).toEqual(goes ? [row.id] : []);
    expect(ids(store)).toEqual(goes ? [] : [row.id]);
  });

  it("a copy does not take over a person's stamp", () => {
    const [kept, gone] = [createMemory(CUT, {}), createMemory(CUT, { tags: ['was-verified', 'release'] })];
    expect(takenOver(kept, gone)?.tags).toEqual(['release']);
  });

  it('a memory whose replacement was forgotten takes a new replacement', async () => {
    const store = makeRoot('replace-again');
    const old = seed(store, 'The staging port is 5433');
    const { newId } = await supersede(apiCtx(store), old.id, 'The staging port is 6000');
    await expect(supersede(apiCtx(store), old.id, 'The staging port is 5434')).rejects.toThrow(newId);

    await forget(apiCtx(store), newId);
    const again = await supersede(apiCtx(store), old.id, 'The staging port is 5434');

    expect(ids(store)).toEqual([old.id, again.newId].sort());
  });
});

// In process each case runs under 0.5 s, so the 30 s process-project timeout is a 60x margin.
describe('the upgrade runs the repair once', () => {
  let dir: string;
  let local: string;
  let global: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    dir = makeRoot('quality-once-cli', { init: false });
    local = join(dir, '.hippo');
    global = join(dir, 'global');
    initTestStore(local);
    initTestStore(global);
    env = {
      ...process.env,
      HIPPO_HOME: global,
      HOME: dir,
      USERPROFILE: dir,
      APPDATA: join(dir, 'AppData', 'Roaming'),
      HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
    };
  });
  // In process, so coverage sees sleep and the daily runner; the runner's own steps still start real children.
  const cli = (...args: string[]) => runCliAs(args, { cwd: dir, env });

  const TOOL_CUT = 'Found local frobctl files to be';
  const PERSON = ['for frobctl keep the old port', 'for frobctl run the check twice'];
  const read = (id: string) => loadAllEntries(local, 'default').find((entry) => entry.id === id);
  const ok = async (...args: string[]) => {
    const run = await cli(...args);
    expect(run.status, run.stderr).toBe(0);
  };
  const retire = (id: string) => {
    const entry = read(id)!;
    onHandle(local, (db) => {
      insertDormantRow(db, { entry, strength: 0.01, reason: 'decay', dormantAt: entry.created });
      db.prepare('DELETE FROM memories WHERE id = ?').run(id);
    });
  };

  it.each([
    ['as this version leaves it', false, false],
    ['as an older hippo left it', true, false],
    ['as an older hippo left it, the old row dormant', true, true],
  ])("an invalidation leaves a person's replacement %s, and junk goes", async (_name, older, dormant) => {
    const junk = seed(local, TOOL_CUT);
    const old = PERSON.map((_text, i) => seed(local, `The frobctl service listens on port ${6000 + i}`));
    for (const [i, row] of old.entries()) await ok('supersede', row.id, PERSON[i]);
    const replacements = old.map((row) => read(row.id)!.supersededBy!);
    await ok('invalidate', 'frobctl');
    expect(replacements.map((id) => read(id)!.confidence)).toEqual(['stale', 'stale']);
    expect(replacements.map((id) => read(id)!.tags.includes('was-verified'))).toEqual([true, true]);
    if (older) {
      for (const id of replacements) {
        const row = read(id)!;
        writeEntry(local, { ...row, tags: row.tags.filter((tag) => tag !== 'was-verified') });
      }
    }
    if (dormant) for (const row of old) retire(row.id);

    await ok('audit', 'repair', '--apply');

    expect(read(junk.id)).toBeUndefined();
    expect(replacements.map((id) => read(id)?.content)).toEqual(PERSON);
  });

  it('a restored memory stays after an invalidation marks it stale', async () => {
    const junk = seed(local, TOOL_CUT);
    await ok('audit', 'repair', '--apply');
    expect(read(junk.id)).toBeUndefined();
    await dormantRestore(apiCtx(local), junk.id);
    await ok('invalidate', 'frobctl');
    expect(read(junk.id)?.confidence).toBe('stale');

    await ok('audit', 'repair', '--apply');

    expect(read(junk.id)?.content).toBe(TOOL_CUT);
  });

  it('a store the last gate marked has its stale junk set aside once', async () => {
    const junk = seed(local, CUT, { confidence: 'stale', tags: ['invalidated'] });
    const db = new DatabaseSync(join(local, 'hippo.db'));
    try {
      setMeta(db, 'quality_repair_gate', '2');
    } finally {
      db.close();
    }
    expect((await repairQualityOnce(storeFilesOf(local), 'default'))?.appliedIds).toEqual([junk.id]);
    expect(flag(local)).toBe('3');
    expect(await repairQualityOnce(storeFilesOf(local), 'default')).toBeNull();
  });

  it('hippo sleep cleans the project store once, after a dry run that changed nothing', async () => {
    const bad = seed(local, CUT);
    const doubtful = seed(local, DOUBTFUL);
    const dry = await cli('sleep', '--dry-run', '--no-learn');
    expect(dry.stdout).not.toContain('once after the upgrade');
    expect(flag(local)).toBe('');

    const first = await cli('sleep', '--no-learn');
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('Set aside 1 automatic memory with a certain defect, once after the upgrade');
    expect(first.stdout).toContain('Bring one back: hippo dormant restore <id>\n');
    expect(first.stdout).toContain('  1 more looks doubtful and was kept; hippo audit repair lists them.');
    expect(ids(local)).not.toContain(bad.id);
    expect(ids(local)).toContain(doubtful.id);

    seed(local, CUT);
    expect((await cli('sleep', '--no-learn')).stdout).not.toContain('once after the upgrade');
  });

  it('a store with only doubtful rows is reported without a "more"', async () => {
    seed(local, DOUBTFUL);
    seed(local, 'Always check which branch the PR merges into');
    const first = await cli('sleep', '--no-learn');
    expect(first.stdout).toContain(
      'Checked old automatic memories once after the upgrade: 2 look doubtful and were kept; hippo audit repair lists them.',
    );
    expect(flag(local)).toBe('3');
  });

  it('a failed repair warns, lets the sleep finish and runs again at the next sleep', async () => {
    const bad = seed(local, CUT);
    writeFileSync(join(local, 'backups'), 'not a folder');
    const failed = await cli('sleep', '--no-learn');
    expect(failed.status).toBe(0);
    expect(failed.stderr).toContain('memory quality repair skipped, tried again next time');
    expect(failed.stdout).toContain('Running consolidation');
    expect(flag(local)).toBe('');
    expect(ids(local)).toContain(bad.id);

    rmSync(join(local, 'backups'));
    expect((await cli('sleep', '--no-learn')).stdout).toContain('Set aside 1 automatic memory');
    expect(ids(local)).not.toContain(bad.id);
  });

  it('the daily runner cleans the global store once and names --global', async () => {
    const bad = seed(global, CUT);
    const first = await cli('daily-runner');
    expect(first.stdout).toContain('Set aside 1 automatic memory with a certain defect, once after the upgrade');
    expect(first.stdout).toContain('Bring one back: hippo dormant restore <id> --global');
    expect(ids(global)).not.toContain(bad.id);
    expect((await cli('daily-runner')).stdout).not.toContain('once after the upgrade');
  });
});
