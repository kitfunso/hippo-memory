import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import nodeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { layerDir, writeMarkdownMirror, writeMirror } from '../../src/store/sqlite/folder-files/mirrors.js';
import { removeActiveTaskMirror, writeRecentSessionMirror } from '../../src/store/sqlite/sessions/session-mirrors.js';
import { makeRoot } from '../_helpers/make-root.js';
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

  it('a write that cannot rename onto its target throws and leaves no temp file', () => {
    const entry = createMemory('blocked mirror');
    blockMarkdownMirror(entry.id, entry.layer);
    expect(() => writeMarkdownMirror(root, entry)).toThrow();
    expect(fs.readdirSync(layerDir(root, entry.layer)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
