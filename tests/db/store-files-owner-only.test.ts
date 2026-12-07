import { describe, expect, it, vi } from 'vitest';
import nodeFs, { type Mode } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { openHippoDb, closeHippoDb, getHippoDbPath } from '../../src/db/index.js';
import { initStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import { forAll, int } from '../_helpers/property.js';

type MkdirOptions = Parameters<typeof nodeFs.mkdirSync>[1];

const askedMode = (options: MkdirOptions): Mode | null | undefined =>
  options instanceof Object ? options.mode : options;

function widerThan(files: readonly string[], limit: number): string[] {
  if (process.platform === 'win32') return [];
  return files.filter((file) => (nodeFs.statSync(file).mode & 0o777 & ~limit) !== 0);
}

function recordingModes(init: () => void) {
  const realMkdir = nodeFs.mkdirSync;
  const folders: { dir: string; mode: Mode | null | undefined }[] = [];
  const mkdir = vi.spyOn(nodeFs, 'mkdirSync').mockImplementation((dir, options) => {
    const created = !nodeFs.existsSync(dir);
    const made = realMkdir(dir, options);
    if (created) folders.push({ dir: String(dir), mode: askedMode(options) });
    return made;
  });
  const open = vi.spyOn(nodeFs, 'openSync');
  syncBuiltinESMExports();
  try {
    init();
    return { folders, opens: [...open.mock.calls] };
  } finally {
    mkdir.mockRestore();
    open.mockRestore();
    syncBuiltinESMExports();
  }
}

describe('a new store', () => {
  it('makes every folder and its database file owner-only, however deep its missing parents go', async () => {
    await forAll(0x7404, 3, int(1, 3), async (drawnDepth) => {
      for (const depth of [0, drawnDepth]) {
        const base = makeRoot('owner-only', { init: false });
        const parents = Array.from({ length: depth }, (_, i) => `missing-${i}`);
        const root = join(base, ...parents, '.hippo');
        const made = [...parents.map((_, i) => join(base, ...parents.slice(0, i + 1))), root];
        const dbPath = getHippoDbPath(root);
        const asked = recordingModes(() => initStore(root));
        const folders = asked.folders.filter(({ dir }) => dir.startsWith(base));
        const db = openHippoDb(root);
        try {
          expect({
            folderModes: [...new Set(folders.map(({ mode }) => mode))],
            rootMade: folders.some(({ dir }) => dir === root),
            databaseOpens: asked.opens
              .filter(([file]) => String(file) === dbPath)
              .map(([, flags, mode]) => [flags, mode]),
            wideFolders: widerThan(made, 0o700),
            wideFiles: widerThan([dbPath, `${dbPath}-wal`, `${dbPath}-shm`], 0o600),
          }).toEqual({
            folderModes: [0o700],
            rootMade: true,
            databaseOpens: [['wx', 0o600]],
            wideFolders: [],
            wideFiles: [],
          });
        } finally {
          closeHippoDb(db);
        }
      }
    });
  });
});
