// A write is recorded on the store's own handle and taken back, and every table is compared before and after.
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { outcome, reject, retrieve, sleepWholeStore } from '../../src/api/index.js';
import { RECALL_RECORDING } from '../../src/api/recall/finish.js';
import { initMemoryStore } from '../../src/api/store-init.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import type { Change } from '../../src/base/ports/store/undo.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import type { DatabaseSyncLike } from '../../src/db/index.js';
import { listTableNames, tableColumns } from '../../src/db/tables.js';
import { upsertVectors } from '../../src/db/vector-store.js';
import { saveDecision } from '../../src/entry/testing.js';
import { closeObject } from '../../src/domain/objects/lifecycle.js';
import { DECISION } from '../../src/domain/objects/decisions.js';
import { ensureKeyGitignored, ignoreMachineFiles } from '../../src/host/key-gitignore.js';
import {
  dropOldUndoFiles,
  nextUndoPath,
  personRuns,
  readUndoFile,
  undoFolder,
  writeUndoFile,
  type UndoFile,
} from '../../src/host/undo-file.js';
import { appendAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { insertEntityRow, insertRelationRow } from '../../src/store/sqlite/graph/graph-writes.js';
import { createApiKey, revokeApiKey } from '../../src/store/sqlite/keys/auth.js';
import { archiveRawMemory } from '../../src/store/sqlite/entries/raw-archive.js';
import { recordChanges } from '../../src/store/sqlite/maintenance/change-recorder.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { deleteEntry } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, writeEntry, readEntry, objectsAt, sqliteStore } = sessionPerTest();

const NAME = 'Anouk Verhaeghe';
const A = `billing deploys run on tuesday and need ${NAME}`;
const B = 'billing deploys need a signed tag and run on tuesday';
const C = 'billing deploys run on tuesday and need two approvals';

interface Seeded {
  readonly root: string;
  readonly raw: MemoryEntry;
  readonly fact: MemoryEntry;
  readonly note: MemoryEntry;
  readonly decisionId: number;
}

/** A raw note with a fact read out of it, a joined note, and a decision with a graph node, a relation and a vector. */
async function seeded(): Promise<Seeded> {
  const root = makeRoot('change-recorder', { config: { replay: { count: 0 } } });
  for (const text of [A, B, C]) writeEntry(root, createMemory(text));
  await sleepWholeStore(apiCtx(root), { noShare: true });
  // A pinned joined note keeps its other texts in a new note when one of its sources goes.
  onHandle(root, (db) => db.exec("UPDATE memories SET pinned = 1 WHERE layer = 'semantic'"));
  const raw = createMemory(A, { kind: 'raw' });
  writeEntry(root, raw);
  const fact = createMemory('the billing deploys have an owner', { extractedFrom: raw.id });
  writeEntry(root, fact);
  const decision = await saveDecision(objectsAt(root), DEFAULT_HALF_LIFE_DAYS, 'default', {
    decisionText: 'two people approve every release',
  });
  const memoryId = parseMemoryId(decision.memoryId!);
  const note = readEntry(root, memoryId)!;
  onHandle(root, (db) => {
    const node = (name: string) =>
      insertEntityRow(db, 'default', {
        entityType: 'decision',
        name,
        memoryId,
        sourceObject: { type: 'decision', id: decision.id },
      });
    const from = node('release approvals').id;
    const to = node('release owners').id;
    insertRelationRow(db, 'default', { fromEntityId: from, toEntityId: to, relType: 'references', memoryId });
    upsertVectors(db, [[note.id, [0.25, -1, 3]]], 'made-up-model');
  });
  return { root, raw, fact, note, decisionId: decision.id };
}

/** Each row of every table but the log, `meta` and the search index, each value as SQL would write it. */
function dump(root: string): Record<string, string[]> {
  const left = (name: string): boolean => !/^(meta|audit_log|memories_(fts|trigram).*)$/.test(name);
  return onHandle(root, (db) =>
    Object.fromEntries(
      listTableNames(db)
        .filter(left)
        .map((table) => {
          const cols = [...tableColumns(db, table)].map((c) => `quote("${c}")`).join(` || ',' || `);
          const rows = db.prepare(`SELECT ${cols} AS r FROM "${table}" ORDER BY 1`).all() as { r: string }[];
          return [table, rows.map((row) => row.r)];
        }),
    ),
  );
}

async function recorded<T>(root: string, write: (db: DatabaseSyncLike) => T): Promise<readonly Change[]> {
  const recording = onHandle(root, (db) => recordChanges(db));
  try {
    await onHandle(root, write);
  } finally {
    onHandle(root, () => recording.stop());
  }
  return recording.changes;
}

const undo = (root: string, changes: readonly Change[]) => sqliteStore(root).person.undo('default', changes, 'cli');

const undoFile = (changes: readonly Change[]): UndoFile => ({
  run: 'run-1',
  store: 'alder',
  tenant: 'default',
  names: [NAME],
  ended: false,
  changes,
});

const REMOVES: ReadonlyArray<readonly [string, (s: Seeded) => Promise<void>]> = [
  [
    'a reject of the text',
    async ({ root }) => {
      await reject(apiCtx(root), { value: A, reason: 'asked' });
    },
  ],
  [
    'a delete of the note of a decision',
    async ({ root, note }) => {
      deleteEntry(root, note.id);
    },
  ],
  [
    'a rewrite of the text of a note',
    async ({ root, note }) => {
      const sql = 'UPDATE memories SET content = ? WHERE id = ?';
      onHandle(root, (db) => db.prepare(sql).run('[removed] approves every release', note.id));
    },
  ],
  [
    'an archive of the raw note',
    async ({ root, raw }) => {
      onHandle(root, (db) => archiveRawMemory(db, raw.id, { reason: 'asked', who: 'cli' }));
    },
  ],
];

it.each(REMOVES)('undo puts every table but the audit log back as before %s', async (_, remove) => {
  const seed = await seeded();
  const before = dump(seed.root);
  const changes = await recorded(seed.root, () => remove(seed));
  expect(dump(seed.root)).not.toEqual(before);

  const file = join(seed.root, 'undo', 'run-1', '1.json');
  writeUndoFile(file, undoFile(changes));
  const result = await undo(seed.root, readUndoFile(file).changes);

  expect(result).toMatchObject({ restored: changes.length, missed: {}, lostColumns: [] });
  expect(dump(seed.root)).toEqual(before);
  await undo(seed.root, changes);
  expect(dump(seed.root)).toEqual(before);
});

it.each([
  ['a normal sleep', (root: string) => sleepWholeStore(apiCtx(root), { noShare: true })],
  [
    'recalls and outcomes',
    async (root: string) => {
      const trace = { recordAs: RECALL_RECORDING.cli };
      const { results } = await retrieve(apiCtx(root), { query: 'billing deploys tuesday', trace });
      await outcome(
        apiCtx(root),
        results.map((row) => row.id),
        true,
      );
    },
  ],
])('after %s of the split-off notes each made row goes and each old row is back', async (_, use) => {
  const { root } = await seeded();
  const ids = () =>
    onHandle(root, (db) => (db.prepare('SELECT id FROM memories').all() as { id: string }[]).map((row) => row.id));
  const old = ids();
  // The seed holds one text two times: the note and its raw copy.
  const twice = () => {
    // SAFETY: the statement names the one column read.
    const texts = onHandle(root, (db) => db.prepare('SELECT content FROM memories').all()) as { content: string }[];
    return texts.length - new Set(texts.map((row) => row.content)).size;
  };
  const copies = twice();
  const changes = await recorded(root, () => reject(apiCtx(root), { value: A, reason: 'asked' }));
  const made = ids().filter((id) => !old.includes(id));
  expect(made.length).toBeGreaterThan(0);
  await use(root);

  const result = await undo(root, changes);

  expect(result.missed).toEqual({});
  expect(ids()).toEqual(expect.arrayContaining(old));
  expect(ids().filter((id) => made.includes(id))).toEqual([]);
  expect(twice()).toBe(copies);
});

it('after a night of decay the undo puts back what the delete changed and counts nothing as missed', async () => {
  const root = makeRoot('change-recorder-night', { config: { replay: { count: 0 } } });
  const summary = createMemory('the billing deploys, in short', { dagLevel: 2 });
  const child = createMemory('the billing deploys run on tuesday', { dagParentId: summary.id });
  for (const entry of [summary, child]) writeEntry(root, entry);
  // Old enough that the next sleep lowers the strength, and stamps the row again.
  const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
  const age = 'UPDATE memories SET created = ?, last_retrieved = ?, updated_at = ?';
  onHandle(root, (db) => db.prepare(age).run(old, old, old));
  const column = (name: string) => {
    // SAFETY: the statement names the one column read, under this name.
    return onHandle(root, (db) => db.prepare(`SELECT ${name} AS v FROM memories WHERE id = ?`).get(child.id)) as
      | { v: string | number }
      | undefined;
  };
  const changes = await recorded(root, () => {
    deleteEntry(root, summary.id);
  });
  const stamped = column('updated_at');
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 86_400_000 });
  try {
    await sleepWholeStore(apiCtx(root), { noShare: true });
  } finally {
    vi.useRealTimers();
  }
  expect(column('updated_at')).not.toEqual(stamped);

  const result = await undo(root, changes);

  expect(result.missed).toEqual({});
  expect(column('dag_parent_id')).toEqual({ v: summary.id });
});

it.each([
  ['decisions', 'decision_text', '[removed] approves every release', 'three people approve every release'],
  ['memories', 'content', '[removed] approves every release', 'three people approve every release'],
  ['memories', 'tags_json', '["[removed]"]', '["ops"]'],
])('undo leaves %s.%s that someone edited after the delete, and says so', async (table, column, masked, edit) => {
  const { root, note, decisionId } = await seeded();
  const id = table === 'memories' ? note.id : decisionId;
  const set = (db: DatabaseSyncLike, value: string) =>
    db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(value, id);
  const changes = await recorded(root, (db) => set(db, masked));
  onHandle(root, (db) => set(db, edit));

  const result = await undo(root, changes);

  expect(result.missed).toEqual({ [table]: 1 });
  expect(dump(root)[table].join()).toContain(edit);
});

it('an undo that fails part way changes nothing, and logs nothing', async () => {
  const { root } = await seeded();
  const changes = await recorded(root, () => reject(apiCtx(root), { value: A, reason: 'asked' }));
  const log = () => onHandle(root, (db) => db.prepare('SELECT id FROM audit_log').all());
  const [before, rows] = [dump(root), log()];
  // The reject's own row is the first change, so it is the last one the undo takes back.
  onHandle(root, (db) => {
    db.function('disk_fails', {}, () => {
      throw new Error('the disk fails');
    });
    db.exec('CREATE TEMP TRIGGER fails BEFORE DELETE ON rejected_values BEGIN SELECT disk_fails(); END');
  });

  await expect(undo(root, changes)).rejects.toThrow('the disk fails');

  expect(dump(root)).toEqual(before);
  expect(log()).toEqual(rows);
});

it('a decision closed after the delete keeps its graph nodes out, and every other row comes back', async () => {
  const { root, note, decisionId } = await seeded();
  const before = dump(root);
  const changes = await recorded(root, () => deleteEntry(root, note.id));
  const closed = { tenantId: 'default', id: decisionId, actor: 'cli', now: new Date() };
  await closeObject(objectsAt(root), DECISION, closed);

  const result = await undo(root, changes);

  expect(result.missed).toEqual({ entities: 2, relations: 1 });
  expect(result.restored).toBe(changes.length - 3);
  const after = dump(root);
  for (const table of ['memories', 'memory_vectors']) expect(after[table]).toEqual(before[table]);
  expect([after.entities, after.relations]).toEqual([[], []]);
});

it('a row whose parent the store refuses stays out too, also in a table with no rowid', async () => {
  const { root } = await seeded();
  await retrieve(apiCtx(root), { query: 'billing deploys', trace: { recordAs: RECALL_RECORDING.cli } });
  expect(dump(root).recall_trace_results.length).toBeGreaterThan(0);
  const changes = await recorded(root, (db) => db.exec('DELETE FROM recall_traces'));
  const rows = changes.filter((change) => change.table === 'recall_trace_results').length;
  onHandle(root, (db) =>
    db.exec("CREATE TEMP TRIGGER no_trace BEFORE INSERT ON recall_traces BEGIN SELECT RAISE(ABORT, 'no'); END"),
  );

  const result = await undo(root, changes);

  expect(result.missed).toEqual({ recall_traces: 1, recall_trace_results: rows });
  expect(dump(root).recall_trace_results).toEqual([]);
});

it('a key the write revoked works again, and the log has one new row with counts', async () => {
  const { root } = await seeded();
  const { keyId } = onHandle(root, (db) => createApiKey(db, { tenantId: 'default', label: 'made-up key' }));
  const log = () => onHandle(root, (db) => db.prepare('SELECT * FROM audit_log ORDER BY id').all());
  const before = dump(root).api_keys;
  const changes = await recorded(root, (db) => revokeApiKey(db, keyId));
  const old = log();

  await undo(root, changes);

  expect(dump(root).api_keys).toEqual(before);
  expect(log().slice(0, -1)).toEqual(old);
  expect(log().at(-1)).toMatchObject({
    op: 'undo',
    actor: 'cli',
    target_id: null,
    metadata_json: '{"notes":0,"records":0,"restored":1,"missed":{},"barred":0}',
  });
});

it('undo takes back no row of another tenant', async () => {
  const { root } = await seeded();
  const theirs = createMemory('a note of the other company', { tenantId: 'birch' });
  writeEntry(root, theirs);
  const changes = await recorded(root, () => deleteEntry(root, theirs.id));
  const before = dump(root);

  const result = await undo(root, changes);

  expect(result.missed.memories).toBe(1);
  expect(dump(root).memories).toEqual(before.memories);
});

it('bytes, a text of 5 MB and an integer over 2^53 come back the same, and a column that is gone is named', async () => {
  const { root } = await seeded();
  const big = createMemory('x'.repeat(5_000_000));
  writeEntry(root, big);
  onHandle(root, (db) => {
    upsertVectors(db, [[big.id, [1.5, 2]]], 'made-up-model');
    db.exec('ALTER TABLE memories ADD COLUMN later_gone TEXT');
    // A generated column takes no write, so it must stay out of the row that goes back.
    db.exec('ALTER TABLE memories ADD COLUMN shout TEXT GENERATED ALWAYS AS (upper(id)) VIRTUAL');
    db.exec(`UPDATE memories SET retrieval_count = 9007199254740993, later_gone = 'x' WHERE id = '${big.id}'`);
  });
  const before = dump(root);
  const file = join(root, 'undo', 'run-1', '1.json');
  writeUndoFile(file, undoFile(await recorded(root, () => deleteEntry(root, big.id))));
  const same = await undo(root, readUndoFile(file).changes);
  expect(same.lostColumns).toEqual([]);
  expect(dump(root)).toEqual(before);

  const changes = await recorded(root, () => deleteEntry(root, big.id));
  onHandle(root, (db) => db.exec('ALTER TABLE memories DROP COLUMN later_gone'));
  const result = await undo(root, changes);

  expect(result).toMatchObject({ missed: {}, lostColumns: ['memories.later_gone'] });
  const sql = 'SELECT length(content) AS n, CAST(retrieval_count AS TEXT) AS seen FROM memories WHERE id = ?';
  const row = onHandle(root, (db) => db.prepare(sql).get(big.id));
  expect(row).toMatchObject({ n: 5_000_000, seen: '9007199254740993' });
});

it('a row that INSERT OR REPLACE dropped comes back', async () => {
  const { root, note } = await seeded();
  const before = dump(root);
  const changes = await recorded(root, (db) => upsertVectors(db, [[note.id, [9, 9, 9]]], 'another-model'));

  await undo(root, changes);

  expect(dump(root)).toEqual(before);
});

it('the triggers and the record are gone after use, also after an error', async () => {
  const { root } = await seeded();
  const left = () =>
    onHandle(root, (db) => [
      db.prepare("SELECT name FROM sqlite_temp_master WHERE type = 'trigger'").all(),
      db.prepare('PRAGMA recursive_triggers').get(),
    ]);
  const clean = left();
  let changes: readonly Change[] = [];
  const failing = recorded(root, (db) => {
    db.exec("UPDATE decisions SET context = 'seen'");
    throw new Error('the write fails');
  });
  await expect(failing).rejects.toThrow('the write fails');
  expect(left()).toEqual(clean);
  changes = await recorded(root, (db) => db.exec("UPDATE decisions SET context = 'seen twice'"));
  onHandle(root, (db) => db.exec("UPDATE decisions SET context = 'not recorded'"));

  expect(changes.map((change) => change.table)).toEqual(['decisions']);
  onHandle(root, (db) => {
    recordChanges(db);
    expect(() => recordChanges(db)).toThrow(/already exists/);
  });
  expect(left()).toEqual(clean);
});

it('an old file of a note that a forget of a person removed is not imported again', async () => {
  const root = makeRoot('change-recorder-import');
  const kept = createMemory('the standup starts at nine');
  const gone = createMemory(A);
  const names = [kept, gone].map((entry) => {
    writeEntry(root, entry);
    return `${entry.layer}/${entry.id}.md`;
  });
  const files = names.map((name) => [join(root, name), readFileSync(join(root, name), 'utf8')] as const);
  onHandle(root, (db) => {
    db.exec('DELETE FROM memories');
    appendAuditEvents(db, [
      { tenantId: 'default', actor: 'cli', op: 'forget_person', metadata: { removedIds: [gone.id] } },
    ]);
  });
  for (const [file, text] of files) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }

  await initMemoryStore(apiCtx(root), names);
  expect([kept, gone].map((entry) => readEntry(root, entry.id)?.id ?? null)).toEqual([kept.id, null]);
});

it('an undo file is private, stays out of Git, takes the next number and is never written over', () => {
  const home = makeRoot('change-recorder-files', { init: false });
  const folder = undoFolder(home, new Date('2026-12-29T10:11:12.345Z'));
  expect(folder).toBe(join(home, 'undo', '2026-12-29T10-11-12.345'));
  expect(nextUndoPath(folder)).toBe(join(folder, '1.json'));
  writeUndoFile(join(folder, '4.json'), undoFile([]));
  expect(nextUndoPath(folder)).toBe(join(folder, '5.json'));
  expect(() => writeUndoFile(join(folder, '4.json'), undoFile([]))).toThrow(/never written over/);
  ignoreMachineFiles(home);
  ensureKeyGitignored(home);
  expect(readFileSync(join(home, '.gitignore'), 'utf8').split('\n')).toContain('undo/');
  if (process.platform === 'win32') return;
  expect([join(folder, '4.json'), folder, dirname(folder)].map((p) => statSync(p).mode & 0o777)).toEqual([
    0o600, 0o700, 0o700,
  ]);
  chmodSync(home, 0o700);
});

it('leaves a readable but expired file out of the person runs before cleanup', () => {
  const home = makeRoot('undo-selection', { init: false });
  const file = join(home, 'undo', 'birch', '1.json');
  writeUndoFile(file, undoFile([]));
  const later = new Date(statSync(file).mtimeMs + 8 * 86_400_000);
  expect(personRuns(home, 'default', later).runs).toEqual([]);
  expect(existsSync(file)).toBe(true);
});

it('continues the expiry sweep after one undo file refuses removal', () => {
  const home = makeRoot('undo-sweep', { init: false });
  const files = ['1.json', '2.json'].map((name) => join(home, 'undo', 'birch', name));
  for (const file of files) writeUndoFile(file, undoFile([]));
  const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
    throw new Error('file busy');
  });
  syncBuiltinESMExports();
  try {
    dropOldUndoFiles(home, new Date(Date.now() + 8 * 86_400_000));
    expect(files.filter((file) => existsSync(file))).toHaveLength(1);
  } finally {
    unlink.mockRestore();
    syncBuiltinESMExports();
  }
});

it('an undo file older than 7 days goes, a newer one stays, and an empty folder goes with its last file', () => {
  const home = makeRoot('change-recorder-old', { init: false });
  const now = new Date('2026-12-30T12:00:00.000Z');
  const aged = (folder: string, name: string, days: number): string => {
    const file = join(home, 'undo', folder, name);
    writeUndoFile(file, undoFile([]));
    const at = new Date(now.getTime() - days * 86_400_000);
    utimesSync(file, at, at);
    return file;
  };
  const gone = [aged('alder', '1.json', 8), aged('birch', '1.json', 7.01)];
  const stays = [aged('alder', '2.json', 6.99)];

  dropOldUndoFiles(home, now);

  expect(gone.map((file) => existsSync(file))).toEqual([false, false]);
  expect(stays.map((file) => existsSync(file))).toEqual([true]);
  expect(existsSync(join(home, 'undo', 'birch'))).toBe(false);
});
