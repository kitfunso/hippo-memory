// A sandbox mounts the home folder read-only, so SQLite cannot make the WAL files beside the global store and refused
// each read of it; recall, the prompt hook and session start then failed for a project that can be written.
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs, { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { contextGet } from '../../src/api/context/context.js';
import { connectWithFacts } from '../../src/db/connect.js';
import { hippoHomeDir } from '../../src/host/agent-homes.js';
import { apiCtx, cwdProject } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

/** Root passes every mode check, so the folder is refused here as a read-only mount refuses it. */
function refuseNewFilesIn(...folders: string[]): void {
  const real = fs.accessSync;
  vi.spyOn(fs, 'accessSync').mockImplementation((at, mode) => {
    if (folders.includes(String(at)) && mode === fs.constants.W_OK) {
      throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    }
    real(at, mode);
  });
  syncBuiltinESMExports();
}

describe('a store in a folder this process may not write', () => {
  it('is read as it stands, with no file made beside it, and takes no write', () => {
    const root = makeRoot('unwritable-folder');
    writeEntry(root, createMemory('the depot crane needs the yellow key'));
    refuseNewFilesIn(root);
    const { db } = connectWithFacts({ hippoRoot: root, runtime: undefined, globalRoot: hippoHomeDir() });
    try {
      expect(db.prepare('SELECT content FROM memories').all()).toEqual([
        { content: 'the depot crane needs the yellow key' },
      ]);
      expect(existsSync(join(root, 'hippo.db-wal'))).toBe(false);
      expect(() => db.exec('DELETE FROM memories')).toThrow('readonly database');
    } finally {
      db.close();
    }
  });

  it.each(['the home folder', 'the home folder and the project'])(
    'answers a context query with %s read-only',
    async (what) => {
      const [home, project] = [makeRoot('unwritable-home'), makeRoot('unwritable-project')];
      vi.stubEnv('HIPPO_HOME', home);
      writeEntry(home, createMemory('the depot crane needs the yellow key'));
      writeEntry(project, createMemory('the crane of this project is blue'));
      refuseNewFilesIn(...(what === 'the home folder' ? [home] : [home, project]));
      const { entries } = await contextGet(apiCtx(project), { q: 'crane', currentProject: cwdProject() });
      expect(entries.map((e) => e.entry.content).sort()).toEqual([
        'the crane of this project is blue',
        'the depot crane needs the yellow key',
      ]);
    },
  );
});
