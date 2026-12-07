import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAllEntries, updateStats, loadLastRecall } from '../_helpers/root-forms.js';
import { DatabaseSync, type DatabaseSyncLike } from '../../src/db/sqlite.js';
import { updateStatsOn } from '../../src/store/sqlite/entries/index-and-stats.js';
import { makeRoot } from '../_helpers/make-root.js';
import { initTestStore } from '../_helpers/store-template.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { both, forAll, int, pick } from '../_helpers/property.js';

const { readEntry, sqliteStore } = sessionPerTest();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const legacyFixtureRoot = path.join(__dirname, '..', 'fixtures', 'legacy-markdown-store');

let tmpDir: string;

const COUNTERS = ['total_remembered', 'total_recalled', 'total_forgotten'] as const;

function counters(db: DatabaseSyncLike): number[] {
  return COUNTERS.map((key) => Number(db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.['value'] ?? 0));
}

function folderFiles(dir: string): string {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith('hippo.db'))
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return `${path.relative(dir, file)}=${fs.readFileSync(file, 'base64')}`;
    })
    .sort()
    .join('\n');
}

beforeEach(() => {
  tmpDir = makeRoot('test', { init: false });
});

describe('store initialization', () => {
  it('imports the explicit legacy markdown fixture into SQLite on first init', async () => {
    fs.cpSync(legacyFixtureRoot, tmpDir, { recursive: true });

    initTestStore(tmpDir);

    const alpha = readEntry(tmpDir, 'mem_legacy_alpha');
    const beta = readEntry(tmpDir, 'mem_legacy_beta');

    expect(alpha).not.toBeNull();
    expect(alpha!.content).toContain('Legacy markdown alpha memory');
    expect(alpha!.tags).toEqual(['legacy', 'block-list', 'migration']);
    expect(alpha!.conflictsWith).toEqual(['mem_legacy_beta']);

    expect(beta).not.toBeNull();
    expect(beta!.tags).toEqual(['legacy', 'semantic', 'fixture']);
    expect(beta!.conflictsWith).toEqual(['mem_legacy_alpha']);
    expect(beta!.pinned).toBe(true);

    expect(loadLastRecall(tmpDir).last_retrieval_ids).toEqual(['mem_legacy_alpha', 'mem_legacy_beta']);

    // SAFETY: reports.stats()' Record<string, unknown> return is buildStatsFromDb's fixed
    // stats-mirror shape (src/store/mirrors.ts), which always includes these counter fields.
    const stats = (await sqliteStore(tmpDir).reports.stats()) as {
      total_remembered: number;
      total_recalled: number;
      total_forgotten: number;
      consolidation_runs: Array<{ timestamp: string; decayed: number; merged: number; removed: number }>;
    };
    expect(stats.total_remembered).toBe(7);
    expect(stats.total_recalled).toBe(11);
    expect(stats.total_forgotten).toBe(2);
    expect(stats.consolidation_runs).toEqual([
      {
        timestamp: '2026-03-03T08:00:00.000Z',
        decayed: 4,
        merged: 1,
        removed: 2,
      },
    ]);

    expect(
      loadAllEntries(tmpDir, 'default')
        .map((entry) => entry.id)
        .sort(),
    ).toEqual(['mem_legacy_alpha', 'mem_legacy_beta']);
  });
});

describe('stats tracking', () => {
  it('a stats or status read leaves every file in the store folder as it found it', async () => {
    initTestStore(tmpDir);
    const statsFile = path.join(tmpDir, 'stats.json');
    const bodies: ReadonlyArray<string | null> = [null, 'null', '[]', '"text"', '7', '{"total_recalled":-1}'];
    const store = sqliteStore(tmpDir);
    await forAll(100, 8, both(pick(bodies), int(0, 3)), async ([body, recalled]) => {
      updateStats(tmpDir, { recalled });
      if (body === null) fs.rmSync(statsFile, { force: true });
      else fs.writeFileSync(statsFile, body);
      const before = folderFiles(tmpDir);
      await store.reports.stats();
      await store.reports.statusCounts(new Date(), 0.1);
      expect(folderFiles(tmpDir) === before ? 'files as found' : 'a read wrote a file').toBe('files as found');
    });
  });

  it('each counter ends at its start plus every increment, ours and those another writer lands between our statements', async () => {
    initTestStore(tmpDir);
    const file = path.join(tmpDir, 'hippo.db');
    const ours = new DatabaseSync(file);
    const other = new DatabaseSync(file);
    let pending: readonly number[] = [];
    const land = (): void => {
      pending.forEach((amount, i) => {
        other.prepare('UPDATE meta SET value = CAST(value AS INTEGER) + ? WHERE key = ?').run(amount, COUNTERS[i]);
      });
      pending = [];
    };
    const db: DatabaseSyncLike = {
      exec: (sql) => ours.exec(sql),
      prepare: (sql) => {
        const stmt = ours.prepare(sql);
        if (!/\bINTO meta\b/.test(sql)) return stmt;
        return {
          run: (...params) => {
            land();
            return stmt.run(...params);
          },
          get: (...params) => stmt.get(...params),
          all: (...params) => stmt.all(...params),
          iterate: (...params) => stmt.iterate(...params),
        };
      },
      close: () => ours.close(),
      function: (name, options, fn) => ours.function(name, options, fn),
      aggregate: (name, options) => ours.aggregate(name, options),
    };
    const amount = int(0, 3);
    const three = both(amount, both(amount, amount));
    try {
      await forAll(104, 12, both(three, three), async ([[remembered, [recalled, forgotten]], [r, [c, f]]]) => {
        const start = counters(ours);
        pending = [r, c, f];
        updateStatsOn(db, { hippoRoot: tmpDir, runtime: undefined }, { remembered, recalled, forgotten });
        land();
        const want = [start[0]! + remembered + r, start[1]! + recalled + c, start[2]! + forgotten + f];
        expect(counters(ours).join() === want.join() ? 'every increment kept' : 'an increment was lost').toBe(
          'every increment kept',
        );
      });
    } finally {
      ours.close();
      other.close();
    }
  });
});
