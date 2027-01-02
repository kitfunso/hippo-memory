import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import nodeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadSearchEntries,
  loadAllEntries,
  updateStats,
  saveActiveTaskSnapshot,
  appendSessionEvent,
  deleteEntry,
  loadLastRecall,
  loadActiveTaskSnapshot,
  clearActiveTaskSnapshot,
  listSessionEvents,
} from '../_helpers/root-forms.js';
import {
  openHippoDb,
  closeHippoDb,
  isFtsAvailable,
  getSchemaVersion,
  getCurrentSchemaVersion,
} from '../../src/db/index.js';
import { Layer } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { consolidate } from '../../src/index.js';
import { DatabaseSync, type DatabaseSyncLike } from '../../src/db/sqlite.js';
import { storeFilesOf } from '../_helpers/env-global-opens.js';
import { updateStatsUnlessBusy } from '../../src/store/sqlite/entries/index-and-stats.js';
import { writeIndexMirror } from '../../src/store/sqlite/folder-files/mirrors.js';
import { writeNoteFile } from '../_helpers/note-file.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { listMemoryConflicts, replaceDetectedConflicts } from '../_helpers/root-forms-parts/conflicts.js';
import { initTestStore } from '../_helpers/store-template.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { arr, both, forAll, int, just, oneOf, pick } from '../_helpers/property.js';

const { writeEntry, readEntry, sqliteStore } = sessionPerTest();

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
  it('creates a SQLite database backbone for new stores', () => {
    initTestStore(tmpDir);

    expect(fs.existsSync(path.join(tmpDir, 'hippo.db'))).toBe(true);
  });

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

  it('imports every legacy mirror or none, so a retry after a failed import still imports them all', async () => {
    const layers = [Layer.Buffer, Layer.Episodic, Layer.Semantic];
    await forAll(131, 4, both(int(2, 4), both(int(0, 3), pick(layers))), ([rows, [at, layer]]) => {
      const root = makeRoot('legacy-tx', { init: false });
      initTestStore(root);
      const db = openHippoDb(root);
      db.exec(
        `CREATE TRIGGER import_fault BEFORE INSERT ON memories WHEN (SELECT COUNT(*) FROM memories) >= ${1 + (at % (rows - 1))} ` +
          `BEGIN SELECT RAISE(ABORT, 'planted import fault'); END`,
      );
      closeHippoDb(db);
      const entries = Array.from({ length: rows }, (_, i) => createMemory(`legacy mirror row ${i}`, { layer }));
      for (const entry of entries) writeNoteFile(root, entry);
      try {
        initTestStore(root);
      } catch (err) {
        if (!(err instanceof Error) || !err.message.includes('planted import fault')) throw err;
      }
      const fix = openHippoDb(root);
      fix.exec('DROP TRIGGER import_fault');
      closeHippoDb(fix);
      initTestStore(root);
      const stored = loadAllEntries(root, 'default')
        .map((entry) => entry.id)
        .sort();
      const written = entries.map((entry) => entry.id).sort();
      expect(stored.join() === written.join() ? 'every mirror imported' : 'a failed import lost rows').toBe(
        'every mirror imported',
      );
    });
  });

  const by = { tenantId: 'default', actor: 'cli', ownScope: null } as const;
  it.each<[string, { kind?: 'raw' }, (id: string) => Promise<object | string | void>]>([
    ['forget', {}, (id) => sqliteStore(tmpDir).entryWrites.forget({ ...by, id: parseMemoryId(id), role: 'admin' })],
    ['reject', {}, (memoryId) => sqliteStore(tmpDir).rejections.apply({ ...by, reason: 'wrong', memoryId })],
    [
      'archive',
      { kind: 'raw' },
      (id) =>
        sqliteStore(tmpDir).entryWrites.archiveRaw({ ...by, reason: 'asked to', id: parseMemoryId(id), role: 'admin' }),
    ],
    [
      'resolve',
      {},
      async (id) => {
        const winner = createMemory('the depot opens at seven');
        writeEntry(tmpDir, winner);
        replaceDetectedConflicts(tmpDir, [{ memoryAId: winner.id, memoryBId: id, reason: 'hours', score: 0.9 }]);
        const [conflict] = await listMemoryConflicts(tmpDir);
        await sqliteStore(tmpDir).conflicts.resolve('default', {
          conflictId: conflict!.id,
          keep: { id: winner.id, scope: null },
          loser: { id, scope: null },
          fate: { kind: 'remove' },
          actor: 'cli',
          reason: 'hours',
          at: new Date().toISOString(),
        });
        deleteEntry(tmpDir, winner.id);
      },
    ],
  ])('a file that outlives the %s of its note never brings it back', async (_verb, fields, remove) => {
    initTestStore(tmpDir);
    const note = createMemory('the depot opens at eight', fields);
    const fact = { ...createMemory('eight is when the depot opens'), extractedFrom: note.id };
    for (const entry of [note, fact]) writeEntry(tmpDir, entry);
    await remove(note.id);
    expect(loadAllEntries(tmpDir, 'default')).toEqual([]);
    for (const entry of [note, fact]) writeNoteFile(tmpDir, entry);

    initTestStore(tmpDir);

    expect(loadAllEntries(tmpDir, 'default')).toEqual([]);
  });

  it('leaves a faded note dormant when its file outlives it and the last live note goes', async () => {
    initTestStore(tmpDir);
    const long = '2001-01-01T00:00:00.000Z';
    const faded = { ...createMemory('the kiln fires at 900 degrees'), created: long, lastRetrieved: long };
    const live = createMemory('the depot opens at eight');
    for (const entry of [faded, live]) writeEntry(tmpDir, entry);
    await consolidate(tmpDir);
    writeNoteFile(tmpDir, faded);
    deleteEntry(tmpDir, live.id);

    initTestStore(tmpDir);

    expect(loadAllEntries(tmpDir, 'default')).toEqual([]);
    expect((await sqliteStore(tmpDir).dormant.list('default', null, {})).map((row) => row.id)).toEqual([faded.id]);
  });

  it('imports the file of a note that somebody else made into a store whose own notes are gone', () => {
    initTestStore(tmpDir);
    const own = createMemory('the depot opens at eight');
    writeEntry(tmpDir, own);
    deleteEntry(tmpDir, own.id);
    const pulled = createMemory('the depot closes at nine');
    for (const entry of [own, pulled]) writeNoteFile(tmpDir, entry);

    initTestStore(tmpDir);

    expect(loadAllEntries(tmpDir, 'default').map((entry) => entry.id)).toEqual([pulled.id]);
  });

  it('fails safe on a corrupt SQLite file and preserves legacy markdown source', () => {
    fs.cpSync(legacyFixtureRoot, tmpDir, { recursive: true });

    const legacyPath = path.join(tmpDir, 'episodic', 'mem_legacy_alpha.md');
    const originalRaw = fs.readFileSync(legacyPath, 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'hippo.db'), 'definitely not sqlite', 'utf8');

    expect(() => initTestStore(tmpDir)).toThrow();
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(originalRaw);
    expect(fs.existsSync(legacyPath)).toBe(true);
  });

  it('tracks schema version through the migration scaffold', () => {
    initTestStore(tmpDir);

    const db = openHippoDb(tmpDir);
    try {
      expect(getSchemaVersion(db)).toBe(getCurrentSchemaVersion());
    } finally {
      closeHippoDb(db);
    }
  });
});

describe('remember + recall round-trip', () => {
  it('writes a memory and reads it back intact', () => {
    initTestStore(tmpDir);

    const entry = createMemory('FRED cache silently dropped TIPS', {
      tags: ['error', 'data-pipeline'],
      layer: Layer.Episodic,
    });

    writeEntry(tmpDir, entry);

    const loaded = readEntry(tmpDir, entry.id);
    expect(loaded).not.toBeNull();
    expect(loaded!.id).toBe(entry.id);
    expect(loaded!.content).toBe('FRED cache silently dropped TIPS');
    expect(loaded!.tags).toContain('error');
    expect(loaded!.tags).toContain('data-pipeline');
    expect(loaded!.layer).toBe(Layer.Episodic);
  });

  it('preserves numeric fields accurately', () => {
    initTestStore(tmpDir);

    const entry = createMemory('test memory');
    const custom = { ...entry, retrievalCount: 7, halfLifeDays: 14, strength: 0.7654 };
    writeEntry(tmpDir, custom);

    const loaded = readEntry(tmpDir, entry.id);
    expect(loaded!.retrievalCount).toBe(7);
    expect(loaded!.halfLifeDays).toBe(14);
    expect(loaded!.strength).toBeCloseTo(0.7654, 3);
  });

  it('handles pinned flag correctly', () => {
    initTestStore(tmpDir);

    const entry = createMemory('pinned rule', { pinned: true });
    writeEntry(tmpDir, entry);

    const loaded = readEntry(tmpDir, entry.id);
    expect(loaded!.pinned).toBe(true);
  });

  it('returns null for non-existent id', () => {
    initTestStore(tmpDir);
    expect(readEntry(tmpDir, 'mem_nonexistent')).toBeNull();
  });
});

describe('deleteEntry', () => {
  it('removes the row so readEntry finds nothing', () => {
    initTestStore(tmpDir);
    const entry = createMemory('delete me');
    writeEntry(tmpDir, entry);

    deleteEntry(tmpDir, entry.id);

    expect(readEntry(tmpDir, entry.id)).toBeNull();
  });
});

describe('stats tracking', () => {
  it('writes at once after a flush, so a flushed root keeps no throttle state', () => {
    initTestStore(tmpDir);
    updateStats(tmpDir, { recalled: 1 });
    updateStats(tmpDir, { recalled: 1 });
    updateStats(tmpDir, { recalled: 1 });
    // SAFETY: stats.json holds the LegacyStats mirror, which always carries total_recalled.
    const file = JSON.parse(fs.readFileSync(path.join(tmpDir, 'stats.json'), 'utf8')) as { total_recalled: number };
    expect(file.total_recalled).toBe(3);
  });

  it('persists stat counters through the SQLite backbone', async () => {
    initTestStore(tmpDir);
    // Longer than any rewrite, so bytes left over from it would break the mirror's JSON.
    fs.writeFileSync(path.join(tmpDir, 'stats.json'), 'x'.repeat(4096));

    updateStats(tmpDir, { remembered: 2, recalled: 1, forgotten: 1 });

    // SAFETY: reports.stats()' Record<string, unknown> return is buildStatsFromDb's fixed
    // stats-mirror shape (src/store/mirrors.ts), which always includes these counter fields.
    const stats = (await sqliteStore(tmpDir).reports.stats()) as {
      total_remembered: number;
      total_recalled: number;
      total_forgotten: number;
    };

    expect(stats.total_remembered).toBe(2);
    expect(stats.total_recalled).toBe(1);
    expect(stats.total_forgotten).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(tmpDir, 'stats.json'), 'utf8'))).toEqual(stats);
  });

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
        updateStatsUnlessBusy(db, storeFilesOf(tmpDir), { remembered, recalled, forgotten }, 'test');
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

describe('index.json and stats.json rewrites', () => {
  function dyingWrite(tenths: number) {
    const realWriteSync = nodeFs.writeSync;
    const realWriteFileSync = nodeFs.writeFileSync;
    const kept = (length: number): number => Math.floor((length * tenths) / 10);
    let died = false;
    const spies = [
      vi.spyOn(nodeFs, 'writeSync').mockImplementationOnce((fd: number, data: NodeJS.ArrayBufferView | string) => {
        const bytes = ArrayBuffer.isView(data)
          ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
          : Buffer.from(data);
        realWriteSync(fd, bytes, 0, kept(bytes.length), 0);
        died = true;
        throw new Error('the process died mid-write');
      }),
      vi.spyOn(nodeFs, 'writeFileSync').mockImplementationOnce((target, data) => {
        const text = String(data);
        realWriteFileSync(target, text.slice(0, kept(text.length)));
        died = true;
        throw new Error('the process died mid-write');
      }),
    ];
    syncBuiltinESMExports();
    return {
      died: () => died,
      disarm: () => {
        for (const spy of spies) spy.mockRestore();
        syncBuiltinESMExports();
      },
    };
  }

  it('a rewrite that dies part way never leaves the file shorter than its last whole write', async () => {
    initTestStore(tmpDir);
    const db = openHippoDb(tmpDir);
    const quiet = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const files = { index: path.join(tmpDir, 'index.json'), stats: path.join(tmpDir, 'stats.json') };
    type File = keyof typeof files;
    const rewrite = {
      index: (n) =>
        writeIndexMirror(tmpDir, {
          version: 1,
          entries: {},
          last_retrieval_ids: Array.from({ length: n }, (_, i) => `mem_${i}`),
          last_trace_id: null,
        }),
      stats: (n) => updateStatsUnlessBusy(db, storeFilesOf(tmpDir), { recalled: n }, 'test'),
    } satisfies Record<File, (n: number) => void>;
    const step = both(pick<File>(['index', 'stats']), both(int(0, 40), oneOf([just(null), int(0, 9)])));
    const edges: Array<[File, [number, number | null]]> = [
      ['index', [40, null]],
      ['stats', [40, null]],
      ['index', [1, 0]],
      ['stats', [1, 0]],
    ];
    try {
      await forAll(0x5606, 6, arr(step, 0, 4), (drawn) => {
        const whole = new Map<File, number>();
        for (const [file, [n, diesAt]] of [...edges, ...drawn]) {
          if (diesAt === null) {
            rewrite[file](n);
            whole.set(file, fs.statSync(files[file]).size);
            continue;
          }
          const write = dyingWrite(diesAt);
          try {
            rewrite[file](n);
          } finally {
            write.disarm();
          }
          const shorter = fs.statSync(files[file]).size < (whole.get(file) ?? 0);
          expect({ file, diesAt, died: write.died(), shorter }).toEqual({ file, diesAt, died: true, shorter: false });
        }
      });
    } finally {
      quiet.mockRestore();
      closeHippoDb(db);
    }
  });
});

describe('SQLite-backed search candidates', () => {
  it('returns targeted candidates for matching queries', () => {
    initTestStore(tmpDir);

    const matching = createMemory('FRED cache silently dropped TIPS during refresh', {
      tags: ['error', 'cache'],
    });
    const unrelated = createMemory('palladium futures rallied on supply shock', {
      tags: ['markets'],
    });

    writeEntry(tmpDir, matching);
    writeEntry(tmpDir, unrelated);

    const candidates = loadSearchEntries(tmpDir, 'cache refresh failure');
    expect(candidates.some((entry) => entry.id === matching.id)).toBe(true);
    expect(candidates.some((entry) => entry.id === unrelated.id)).toBe(false);
  });

  it('sleep rebuilds the FTS mirror if it goes missing', async () => {
    initTestStore(tmpDir);

    const entry = createMemory('cache refresh failure in gold pipeline', {
      tags: ['cache', 'error'],
    });
    writeEntry(tmpDir, entry);

    const db = openHippoDb(tmpDir);
    const hadFts = isFtsAvailable(db);
    if (hadFts) {
      db.exec('DELETE FROM memories_fts');
    }
    closeHippoDb(db);

    const candidates = loadSearchEntries(tmpDir, 'cache refresh');
    expect(candidates.some((candidate) => candidate.id === entry.id)).toBe(true);

    await consolidate(tmpDir);
    const reopened = openHippoDb(tmpDir);
    try {
      if (hadFts) {
        // SAFETY: the query selects a single COUNT(*) AS count aggregate, so the row
        // (if any) is shaped { count: number }.
        const row = reopened.prepare('SELECT COUNT(*) AS count FROM memories_fts WHERE id = ?').get(entry.id) as
          | { count?: number }
          | undefined;
        expect(Number(row?.count ?? 0)).toBe(1);
      }
    } finally {
      closeHippoDb(reopened);
    }
  });
});

describe('loadAllEntries', () => {
  it('returns all stored entries', () => {
    initTestStore(tmpDir);
    const entries = [createMemory('first'), createMemory('second'), createMemory('third')];
    for (const e of entries) writeEntry(tmpDir, e);

    const all = loadAllEntries(tmpDir, 'default');
    expect(all).toHaveLength(3);
  });

  it('returns empty array for fresh store', () => {
    initTestStore(tmpDir);
    expect(loadAllEntries(tmpDir, 'default')).toHaveLength(0);
  });
});

describe('active task snapshots', () => {
  it('persists and reloads the current active snapshot', () => {
    initTestStore(tmpDir);

    const saved = saveActiveTaskSnapshot(tmpDir, 'default', {
      task: 'Finish SQLite migration hardening',
      summary: 'Build, tests, and smoke pass locally.',
      nextStep: 'Implement active session resume snapshot support.',
      source: 'test',
    });

    const loaded = loadActiveTaskSnapshot(tmpDir, 'default');
    expect(loaded).not.toBeNull();
    expect(loaded!.id).toBe(saved.id);
    expect(loaded!.task).toBe('Finish SQLite migration hardening');
    expect(loaded!.summary).toBe('Build, tests, and smoke pass locally.');
    expect(loaded!.nextStep).toBe('Implement active session resume snapshot support.');
    expect(loaded!.status).toBe('active');
    expect(loaded!.sessionId).toBeNull();

    const mirrorPath = path.join(tmpDir, 'buffer', 'active-task.md');
    expect(fs.existsSync(mirrorPath)).toBe(true);
    expect(fs.readFileSync(mirrorPath, 'utf8')).toContain('Implement active session resume snapshot support.');
  });

  it('leaves the mirror alone on a read of the same text, and writes it again when it is gone', () => {
    initTestStore(tmpDir);
    const mirror = path.join(tmpDir, 'buffer', 'active-task.md');
    saveActiveTaskSnapshot(tmpDir, 'default', { task: 'ship', summary: 'moved', nextStep: 'gates', source: 'test' });
    const old = new Date('2026-01-01T00:00:00.000Z');
    fs.utimesSync(mirror, old, old);

    expect(loadActiveTaskSnapshot(tmpDir, 'default')?.task).toBe('ship');
    expect(fs.statSync(mirror).mtimeMs).toBe(old.getTime());

    fs.rmSync(mirror);
    expect(loadActiveTaskSnapshot(tmpDir, 'default')?.task).toBe('ship');
    expect(fs.readFileSync(mirror, 'utf8')).toContain('ship');
  });

  it('persists an optional session link with the active snapshot', () => {
    initTestStore(tmpDir);

    saveActiveTaskSnapshot(tmpDir, 'default', {
      task: 'Ship session continuity',
      summary: 'Structured session events are flowing.',
      nextStep: 'Surface the session trail in context output.',
      source: 'test',
      sessionId: 'sess_alpha',
    });

    const loaded = loadActiveTaskSnapshot(tmpDir, 'default');
    expect(loaded).not.toBeNull();
    expect(loaded!.sessionId).toBe('sess_alpha');

    const mirrorPath = path.join(tmpDir, 'buffer', 'active-task.md');
    expect(fs.readFileSync(mirrorPath, 'utf8')).toContain('sess_alpha');
  });

  it('supersedes the previous active snapshot when a new one is saved', () => {
    initTestStore(tmpDir);

    const first = saveActiveTaskSnapshot(tmpDir, 'default', {
      task: 'First task',
      summary: 'First summary',
      nextStep: 'First next step',
      source: 'test',
    });

    const second = saveActiveTaskSnapshot(tmpDir, 'default', {
      task: 'Second task',
      summary: 'Second summary',
      nextStep: 'Second next step',
      source: 'test',
    });

    const loaded = loadActiveTaskSnapshot(tmpDir, 'default');
    expect(loaded).not.toBeNull();
    expect(loaded!.id).toBe(second.id);
    expect(loaded!.task).toBe('Second task');

    const db = openHippoDb(tmpDir);
    try {
      // SAFETY: the query selects only the status column from task_snapshots, a TEXT
      // column, for a single row by primary key.
      const row = db.prepare('SELECT status FROM task_snapshots WHERE id = ?').get(first.id) as
        | { status?: string }
        | undefined;
      expect(row?.status).toBe('superseded');
    } finally {
      closeHippoDb(db);
    }
  });

  it('clears the active snapshot and removes the mirror file', async () => {
    initTestStore(tmpDir);

    saveActiveTaskSnapshot(tmpDir, 'default', {
      task: 'Task to clear',
      summary: 'Some progress',
      nextStep: 'Nothing else',
      source: 'test',
    });

    expect(await clearActiveTaskSnapshot(tmpDir, 'default')).toBe(true);
    expect(loadActiveTaskSnapshot(tmpDir, 'default')).toBeNull();
    expect(fs.existsSync(path.join(tmpDir, 'buffer', 'active-task.md'))).toBe(false);
  });
});

describe('session events', () => {
  it('stores and reloads recent session events in chronological order', async () => {
    initTestStore(tmpDir);

    await appendSessionEvent(tmpDir, 'default', {
      sessionId: 'sess_alpha',
      task: 'Ship continuity',
      eventType: 'plan',
      content: 'Decide on the first thin slice.',
      source: 'test',
      metadata: { step: 1 },
    });

    await appendSessionEvent(tmpDir, 'default', {
      sessionId: 'sess_alpha',
      task: 'Ship continuity',
      eventType: 'progress',
      content: 'Schema migration is done.',
      source: 'test',
      metadata: { step: 2 },
    });

    const events = listSessionEvents(tmpDir, 'default', { session_id: 'sess_alpha', limit: 5 });
    expect(events).toHaveLength(2);
    expect(events[0]!.eventType).toBe('plan');
    expect(events[0]!.metadata).toEqual({ step: 1 });
    expect(events[1]!.eventType).toBe('progress');
    expect(events[1]!.content).toContain('Schema migration');

    const mirrorPath = path.join(tmpDir, 'buffer', 'recent-session.md');
    expect(fs.existsSync(mirrorPath)).toBe(true);
    expect(fs.readFileSync(mirrorPath, 'utf8')).toContain('sess_alpha');
  });

  it('can filter down to the newest session trail', async () => {
    initTestStore(tmpDir);

    await appendSessionEvent(tmpDir, 'default', {
      sessionId: 'sess_old',
      task: 'Old task',
      eventType: 'note',
      content: 'Old event',
      source: 'test',
    });

    await appendSessionEvent(tmpDir, 'default', {
      sessionId: 'sess_new',
      task: 'New task',
      eventType: 'note',
      content: 'Newest event',
      source: 'test',
    });

    const latest = listSessionEvents(tmpDir, 'default', { limit: 1 });
    expect(latest).toHaveLength(1);
    expect(latest[0]!.sessionId).toBe('sess_new');
    expect(latest[0]!.content).toBe('Newest event');
  });
});
