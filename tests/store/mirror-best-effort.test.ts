import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import nodeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { Layer } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import {
  layerDir,
  removeEntryMirrors,
  writeMarkdownMirror,
  writeMirror,
  writeRowMirrors,
} from '../../src/store/sqlite/folder-files/mirrors.js';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { consolidate } from '../../src/index.js';
import { removeActiveTaskMirror, writeRecentSessionMirror } from '../../src/store/sqlite/sessions/session-mirrors.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { makeRoot } from '../_helpers/make-root.js';
import { initTestStore } from '../_helpers/store-template.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { log, type LogFields } from '../../src/base/util/log.js';
import { arr, both, forAll, int, just, oneOf, pick } from '../_helpers/property.js';
import {
  batchWriteAndDeleteInFolder,
  clearActiveTaskSnapshot,
  deleteEntry,
  loadActiveTaskSnapshot,
  readEntry,
  saveActiveTaskSnapshot,
  writeEntry,
} from '../_helpers/root-forms.js';

let root: string;

beforeEach(() => {
  root = makeRoot('mirror');
  // A non-empty store short-circuits initStore's legacy-markdown bootstrap scan,
  // which would otherwise try to read the blocking directory below as a .md file.
  writeEntry(root, createMemory('seed row so legacy bootstrap never rescans'));
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function writeRows(entries: Parameters<typeof writeRowMirrors>[2]): string[] {
  const db = openHippoDb(root);
  try {
    return writeRowMirrors(db, root, entries);
  } finally {
    closeHippoDb(db);
  }
}

// Writes no longer touch index.json, so the failure vector is a directory at the entry's own .md path.
function blockMarkdownMirror(entryId: string, layer: string): void {
  fs.mkdirSync(path.join(root, layer, `${entryId}.md`));
}

describe('mirror write failures after COMMIT', () => {
  it('writeEntry keeps the committed row and warns instead of throwing', () => {
    const entry = createMemory('mirror failure keeps the row');
    blockMarkdownMirror(entry.id, entry.layer);
    expect(() => writeEntry(root, entry)).not.toThrow();
    expect(readEntry(root, entry.id)?.content).toBe('mirror failure keeps the row');
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining(`${entry.id}.md`));
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('not refreshed'));
  });

  it('a project merge that committed is reported as done when a copy it set aside keeps its file', async () => {
    const source = 'agent-memory:claude-code:note.md';
    const tags = ['claude-code-memory'];
    const text = 'the deploy job needs the staging flag';
    writeEntry(root, { ...createMemory(text, { source, tags }), originProject: 'into' });
    const copy = { ...createMemory(text, { source, tags }), originProject: 'from' };
    writeEntry(root, copy);
    const file = path.join(root, copy.layer, `${copy.id}.md`);
    fs.rmSync(file);
    fs.mkdirSync(file);

    const merge = { from: 'from', into: 'into', dryRun: false };
    const { setAside } = await sqliteStore(root).projectTags.merge({ tenantId: 'default', actor: 'test' }, merge);

    expect(setAside).toEqual([copy.id]);
  });

  it('batchWriteAndDelete and deleteEntry report their committed changes as done', () => {
    const entry = createMemory('batch row survives a mirror failure');
    blockMarkdownMirror(entry.id, entry.layer);
    expect(() => batchWriteAndDeleteInFolder(root, [entry], [])).not.toThrow();
    expect(readEntry(root, entry.id)).not.toBeNull();
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining(`${entry.id}.md`));
    expect(deleteEntry(root, entry.id)).toBe(true);
    expect(readEntry(root, entry.id)).toBeNull();
  });
});

// Each replace is a temp file and a rename, so the rename count is the disk work of a sleep.
describe('a batch of mirrors', () => {
  it('replaces only the files whose shared text changed', () => {
    const same = createMemory('the export job writes its lock file next to the report');
    const drifted = createMemory('the invoice queue drains before the nightly backup starts');
    for (const entry of [same, drifted]) writeEntry(root, entry);
    writeRows([same, drifted]);
    const rename = vi.spyOn(nodeFs, 'renameSync');
    syncBuiltinESMExports();
    try {
      // Every field one machine works out for itself.
      const counted = {
        ...same,
        lastRetrieved: '2020-01-01T00:00:00.000Z',
        retrievalCount: 3,
        strength: 0.5,
        halfLifeDays: 1,
        outcomeScore: 1,
        outcomePositive: 2,
        outcomeNegative: 1,
        conflictsWith: [drifted.id],
      };
      const tagged = { ...drifted, tags: ['backup'], strength: 0.5 };
      expect(writeRows([counted, tagged])).toEqual([same.id, drifted.id]);
      expect(rename.mock.calls.map(([, to]) => path.basename(String(to)))).toEqual([`${drifted.id}.md`]);
    } finally {
      rename.mockRestore();
      syncBuiltinESMExports();
    }
    const file = path.join(layerDir(root, drifted.layer), `${drifted.id}.md`);
    expect(fs.readFileSync(file, 'utf8')).toMatch(/^strength: 0\.5$/m);
  });

  it('leaves no file for a note that another process forgot after this batch read it', () => {
    const kept = createMemory('the parcel scanner needs a full battery before the shift');
    const forgotten = createMemory('the old door code of the depot is on the yellow card');
    for (const entry of [kept, forgotten]) writeEntry(root, entry);
    function* readThenForgotten() {
      deleteEntry(root, forgotten.id);
      yield kept;
      yield forgotten;
    }
    writeRows(readThenForgotten());
    const files = fs.readdirSync(layerDir(root, Layer.Episodic));
    expect([kept, forgotten].map(({ id }) => files.includes(`${id}.md`))).toEqual([true, false]);
  });
});

function fieldsOf(calls: readonly (readonly [string, LogFields?])[], text: string): (LogFields | undefined)[] {
  return calls.filter(([message]) => message.includes(text)).map(([, fields]) => fields);
}

const carriesError = (fields: LogFields | undefined): boolean =>
  Boolean(fields?.['errorClass']) && Boolean(fields?.['stack']);

describe('a delete that reports success and leaves the file', () => {
  it('is told with the path of the file, never called done', () => {
    const entry = createMemory('the door code of the depot is on the yellow card');
    writeEntry(root, entry);
    const unlink = fs.unlinkSync;
    const spy = vi.spyOn(nodeFs, 'unlinkSync').mockImplementation((file) => {
      if (!String(file).endsWith(`${entry.id}.md`)) unlink(file);
    });
    syncBuiltinESMExports();
    try {
      expect(deleteEntry(root, entry.id)).toBe(true);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    const file = path.join(layerDir(root, entry.layer), `${entry.id}.md`);
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining(`delete it manually: ${file}`));
  });
});

describe('a mirror failure keeps its error', () => {
  it('warns about a session mirror it could not refresh with the error class and stack, on a read or a clear', async () => {
    const snapshot = { summary: 'moved', nextStep: 'gates', source: 'test' };
    await forAll(176, 6, both(pick(['read', 'clear'] as const), int(0, 9)), async ([step, n]) => {
      const at = makeRoot('mirror-fields');
      writeEntry(at, createMemory('seed row so legacy bootstrap never rescans'));
      const mirror = path.join(at, 'buffer', 'active-task.md');
      const warned = vi.spyOn(log, 'warn');
      try {
        saveActiveTaskSnapshot(at, 'default', { ...snapshot, task: `ship ${n}` });
        fs.rmSync(mirror, { force: true });
        fs.mkdirSync(mirror, { recursive: true });
        if (step === 'read') loadActiveTaskSnapshot(at, 'default');
        else await clearActiveTaskSnapshot(at, 'default');
        const lines = fieldsOf(warned.mock.calls, 'active-task.md not refreshed');
        const kept = lines.length > 0 && lines.every(carriesError);
        expect(kept ? 'warned with its error' : 'warned without the error').toBe('warned with its error');
      } finally {
        warned.mockRestore();
      }
    });
  });

  it('logs the first failed purge of a deleted memory mirror at debug with its error, before the retry', async () => {
    await forAll(
      183,
      6,
      both(arr(pick([Layer.Buffer, Layer.Episodic, Layer.Semantic]), 1, 3), int(0, 9)),
      async ([layers, n]) => {
        const debugs = vi.spyOn(log, 'debug');
        try {
          const ids = layers.map((layer, i) => {
            const entry = createMemory(`purged row ${n} ${i}`, { layer });
            writeEntry(root, entry);
            fs.rmSync(path.join(root, layer, `${entry.id}.md`), { force: true });
            blockMarkdownMirror(entry.id, layer);
            return entry.id;
          });
          for (const id of ids) deleteEntry(root, id);
          const logged = ids.every((id) => {
            const lines = fieldsOf(debugs.mock.calls, `mirror cleanup for ${id} failed once`);
            return lines.length === 1 && lines.every(carriesError);
          });
          expect(logged ? 'first failure logged' : 'first failure unlogged').toBe('first failure logged');
        } finally {
          debugs.mockRestore();
        }
      },
    );
  });
});

describe('the active-task mirror on a read', () => {
  const snapshot = { task: 'ship', summary: 'moved', nextStep: 'gates', source: 'test' };
  const mirror = (): string => path.join(root, 'buffer', 'active-task.md');

  it('a mirror that cannot be written leaves the read whole and is warned about', () => {
    saveActiveTaskSnapshot(root, 'default', snapshot);
    fs.rmSync(mirror());
    fs.mkdirSync(mirror());
    expect(loadActiveTaskSnapshot(root, 'default')?.task).toBe('ship');
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('active-task.md not refreshed'));
  });

  it('the warning for a mirror that a read could not refresh names the read, not a database write', () => {
    saveActiveTaskSnapshot(root, 'default', snapshot);
    fs.rmSync(mirror());
    fs.mkdirSync(mirror());
    loadActiveTaskSnapshot(root, 'default');
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('the read succeeded'));
    expect(process.stderr.write).not.toHaveBeenCalledWith(expect.stringContaining('the database write succeeded'));
  });

  it('a mirror that cannot be removed leaves the read of no active task whole and is warned about', () => {
    fs.mkdirSync(mirror(), { recursive: true });
    expect(loadActiveTaskSnapshot(root, 'default')).toBeNull();
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('active-task.md not refreshed'));
  });
});

describe('clearing the active task', () => {
  it('reports a clear that committed as done when its mirror cannot be removed, and warns', async () => {
    const mirror = path.join(root, 'buffer', 'active-task.md');
    saveActiveTaskSnapshot(root, 'default', { task: 'ship', summary: 'moved', nextStep: 'gates', source: 'test' });
    fs.rmSync(mirror);
    fs.mkdirSync(mirror);

    await expect(clearActiveTaskSnapshot(root, 'default')).resolves.toBe(true);

    expect(loadActiveTaskSnapshot(root, 'default')).toBeNull();
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('active-task.md not refreshed'));
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('the database write succeeded'));
  });
});

// On Windows, Node before 24.14 has an rmSync that leaves such a path and reports success.
describe('a store under a folder with an accent', () => {
  it('keeps no file of a forgotten note or of a cleared task', async () => {
    const store = path.join(root, 'José');
    initTestStore(store);
    const files = () => fs.readdirSync(store, { recursive: true }).filter((file) => String(file).endsWith('.md'));
    const entry = createMemory('the door code of the depot is on the yellow card');
    writeEntry(store, entry);
    saveActiveTaskSnapshot(store, 'default', { task: 'ship', summary: 'moved', nextStep: 'gates', source: 'test' });
    expect(files()).toHaveLength(2);

    deleteEntry(store, entry.id);
    await clearActiveTaskSnapshot(store, 'default');

    expect(files()).toEqual([]);
  });
});

describe('a session mirror another thread removed after the check', () => {
  it.each([
    ['the active-task mirror', () => removeActiveTaskMirror(root, 'default')],
    ['the recent-session mirror', () => writeRecentSessionMirror(root, 'default', [])],
  ])('removing %s is not an error', (_name, remove) => {
    const exists = vi.spyOn(nodeFs, 'existsSync').mockReturnValue(true);
    syncBuiltinESMExports();
    try {
      expect(remove).not.toThrow();
    } finally {
      exists.mockRestore();
      syncBuiltinESMExports();
    }
  });
});

describe('a memory another process forgets while its mirror is written', () => {
  /** Runs `during` just before the first call of `name` on the mirror of `id`. */
  function before(name: 'realpathSync' | 'renameSync', id: string, during: () => void, act: () => void): void {
    const real: Function = nodeFs[name];
    let ran = false;
    const spy = vi.spyOn(nodeFs, name).mockImplementation((...args: unknown[]) => {
      if (!ran && String(args.at(-1)).endsWith(`${id}.md`)) {
        ran = true;
        during();
      }
      return real(...args);
    });
    syncBuiltinESMExports();
    try {
      act();
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
    expect(ran).toBe(true);
  }

  it('is no error when the file goes between two looks at it', () => {
    const file = path.join(root, 'episodic', 'vanishing.md');
    writeMirror(file, 'old');

    before(
      'realpathSync',
      'vanishing',
      () => fs.unlinkSync(file),
      () => writeMirror(file, 'new'),
    );

    expect(fs.readFileSync(file, 'utf8')).toBe('new');
  });

  it('is no error when another command took the file first', () => {
    const seen = vi.spyOn(nodeFs, 'existsSync').mockReturnValue(true);
    syncBuiltinESMExports();
    try {
      expect(() => removeEntryMirrors(root, 'taken-already')).not.toThrow();
    } finally {
      seen.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('does not come back as a file', () => {
    const entry = createMemory('forgotten while its file was written');
    writeEntry(root, entry);

    before(
      'renameSync',
      entry.id,
      () => void deleteEntry(root, entry.id),
      () => void batchWriteAndDeleteInFolder(root, [{ ...entry, strength: 0.5 }], []),
    );

    expect(readEntry(root, entry.id)).toBeNull();
    expect(fs.existsSync(path.join(layerDir(root, entry.layer), `${entry.id}.md`))).toBe(false);
  });
});

describe('mirror files are replaced whole', () => {
  it('writeMarkdownMirror leaves the new content and no temp file beside it', () => {
    const entry = createMemory('first wording of the mirror');
    writeMarkdownMirror(root, entry);
    writeMarkdownMirror(root, { ...entry, content: 'second wording of the mirror' });
    const dir = layerDir(root, entry.layer);
    expect(fs.readdirSync(dir).filter((name) => name.startsWith(entry.id))).toEqual([`${entry.id}.md`]);
    expect(fs.readFileSync(path.join(dir, `${entry.id}.md`), 'utf8')).toContain('second wording of the mirror');
  });

  it('leaves the mirror whole, old or new, when a write of it dies part way through', async () => {
    const real = nodeFs.writeFileSync;
    const texts = ['first wording of the mirror', 'a second, longer wording of the mirror file', 'third'];
    const writes = arr(both(pick(texts), oneOf([just(null), int(0, 9)])), 1, 4);
    let n = 0;
    await forAll(0x5403, 12, writes, async (steps) => {
      const file = path.join(root, 'episodic', `mirror-${n++}.md`);
      const onDisk = (): string | null => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
      let whole: string | null = null;
      for (const [text, diesAt] of steps) {
        if (diesAt === null) {
          writeMirror(file, text);
          whole = text;
          continue;
        }
        const dies = vi.spyOn(nodeFs, 'writeFileSync').mockImplementationOnce((target) => {
          real(target, text.slice(0, Math.floor((text.length * diesAt) / 10)));
          throw new Error('the process died mid-write');
        });
        syncBuiltinESMExports();
        try {
          expect(() => writeMirror(file, text)).toThrow('the process died mid-write');
        } finally {
          dies.mockRestore();
          syncBuiltinESMExports();
        }
        expect(onDisk()).toBe(whole);
      }
    });
  });

  it('writeMarkdownMirror keeps the old file when the new one cannot be written', () => {
    const entry = createMemory('first wording of the mirror');
    writeMarkdownMirror(root, entry);
    const full = vi.spyOn(nodeFs, 'writeFileSync').mockImplementationOnce(() => {
      throw new Error('no space left on device');
    });
    syncBuiltinESMExports();
    try {
      expect(() => writeMarkdownMirror(root, { ...entry, pinned: true })).toThrow('no space left on device');
    } finally {
      full.mockRestore();
      syncBuiltinESMExports();
    }
    const file = path.join(layerDir(root, entry.layer), `${entry.id}.md`);
    expect(fs.readFileSync(file, 'utf8')).toContain('first wording of the mirror');
  });

  it('a write that cannot rename onto its target throws and leaves no temp file', () => {
    const entry = createMemory('blocked mirror');
    blockMarkdownMirror(entry.id, entry.layer);
    expect(() => writeMarkdownMirror(root, entry)).toThrow();
    expect(fs.readdirSync(layerDir(root, entry.layer)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe('a saved change whose mirror cannot be written', () => {
  it('is reported as done and kept, whichever writer saved it and whichever layer blocks its mirror', async () => {
    const layers = [Layer.Buffer, Layer.Episodic, Layer.Semantic];
    const cases = [
      ['writeEntry', 'own layer'],
      ['writeEntry', 'other layer'],
      ['batchWriteAndDelete', 'other layer'],
    ] as const;
    await forAll(0x9999, 2, both(pick(layers), int(0, 9)), async ([layer, n]) => {
      const seen: Record<string, string[]> = {};
      for (const [writer, where] of cases) {
        const entry = createMemory(`saved change ${n} by ${writer} in ${where}`, { layer });
        blockMarkdownMirror(entry.id, where === 'own layer' ? layer : layers[(layers.indexOf(layer) + 1) % 3]!);
        const write =
          writer === 'writeEntry'
            ? () => writeEntry(root, entry)
            : () => batchWriteAndDeleteInFolder(root, [entry], []);
        const reported = await Promise.resolve()
          .then(write)
          .then(() => 'done', String);
        const stored = readEntry(root, entry.id)?.content === entry.content ? 'stored' : 'missing';
        const removed = await Promise.resolve()
          .then(() => deleteEntry(root, entry.id))
          .then((gone) => (gone ? 'deleted' : 'kept'), String);
        seen[`${writer} ${where}`] = [reported, stored, removed];
      }
      expect(seen).toEqual({
        'writeEntry own layer': ['done', 'stored', 'deleted'],
        'writeEntry other layer': ['done', 'stored', 'deleted'],
        'batchWriteAndDelete other layer': ['done', 'stored', 'deleted'],
      });
    });
  });
});

describe('a saved chat message has no markdown mirror', () => {
  type Entry = ReturnType<typeof createMemory>;
  const message = (pinned = false): Entry =>
    createMemory('Zebedee wants the layoffs plan by Friday', { tags: ['user-message'], pinned });
  const fileOf = (e: Entry) => path.join(layerDir(root, e.layer), `${e.id}.md`);
  const leave = (e: Entry) => writeMirror(fileOf(e), serializeEntry(e));

  it.each([
    ['writeMarkdownMirror', (e: Entry) => writeMarkdownMirror(root, e)],
    // The id still counts as served, or a due mark on it would never clear.
    [
      'writeRowMirrors',
      (e: Entry) => {
        writeEntry(root, e);
        expect(writeRows([e])).toEqual([e.id]);
      },
    ],
  ])('%s writes no file for it and removes one that is there', (_name, write) => {
    const entry = message();
    write(entry);
    expect(fs.existsSync(fileOf(entry))).toBe(false);
    leave(entry);
    write(entry);
    expect(fs.existsSync(fileOf(entry))).toBe(false);
  });

  // Pinned, so sleep has no strength to refresh and only the removal pass can reach the file.
  it('sleep removes a file left for a message, and no other file', async () => {
    const typed = message(true);
    const note = createMemory('the release train leaves on Tuesday', { pinned: true });
    writeEntry(root, typed);
    writeEntry(root, note);
    leave(typed);
    const orphan = message();
    leave(orphan);

    await consolidate(root);

    expect(fs.existsSync(fileOf(typed))).toBe(false);
    expect(fs.existsSync(fileOf(note))).toBe(true);
    expect(fs.existsSync(fileOf(orphan))).toBe(true);
  });
});
