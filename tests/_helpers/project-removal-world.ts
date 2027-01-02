// A project store and a global store, with the folder of the project as the working folder.
import { join } from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { runCli } from '../../src/cli.js';
import type { CreateMemoryOptions, MemoryEntry } from '../../src/base/memory/entry.js';
import { insertDormantRow } from '../../src/store/sqlite/dormant/dormant-rows.js';
import { createMemory } from './default-half-life-memory.js';
import { makeRoot } from './make-root.js';
import { runInProcess } from './run-in-process.js';
import { sessionPerTest } from './session-per-test.js';
import { storeContents } from './store-contents.js';
import { initTestStore } from './store-template.js';
import { onHandle } from './test-session.js';

export type NoteOptions = Partial<CreateMemoryOptions & MemoryEntry>;

/** Call once at the top of a test file: each test gets new stores. */
export function projectWorld() {
  const session = sessionPerTest();
  const { writeEntry } = session;
  // Set anew before each test, so read them through this object.
  const at = { cwd: '', local: '', shared: '' };
  const savedCwd = process.cwd();

  beforeEach(() => {
    at.cwd = makeRoot('project-removal', { init: false });
    at.local = join(at.cwd, '.hippo');
    at.shared = join(at.cwd, 'global-hippo');
    initTestStore(at.local);
    initTestStore(at.shared);
    vi.stubEnv('HIPPO_HOME', at.shared);
    vi.stubEnv('HIPPO_TENANT', 'default');
    vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
    process.chdir(at.cwd);
  });
  afterEach(() => {
    process.chdir(savedCwd);
  });

  const hippo = (...args: string[]) => runInProcess(() => runCli(['node', 'hippo', ...args]));

  function note(root: string, text: string, options: NoteOptions = {}): MemoryEntry {
    const entry = { ...createMemory(text, options), originProject: 'alder', ...options };
    writeEntry(root, entry);
    return entry;
  }

  function faded(root: string, text: string, options: NoteOptions = {}): MemoryEntry {
    const entry = { ...createMemory(text), originProject: 'alder', ...options };
    const dormantAt = '2026-05-01T00:00:00.000Z';
    onHandle(root, (db) => insertDormantRow(db, { entry, reason: 'decay', strength: 0.01, dormantAt }));
    return entry;
  }

  const state = () => [at.local, at.shared].map(storeContents);

  /** What both stores hold, after the command that writes the note files a removal or undo left due. */
  async function settled() {
    for (const flags of [[], ['--global']]) expect((await hippo('projects', 'list', ...flags)).status).toBe(0);
    return state();
  }

  const forgotten = () =>
    [at.local, at.shared].map((root) =>
      onHandle(root, (db) => Number(db.prepare("SELECT value FROM meta WHERE key = 'total_forgotten'").get()?.value)),
    );

  return { ...session, at, hippo, note, faded, state, settled, forgotten };
}

/** A copy that hippo shared or a person promoted, as the global store holds it. */
export const copyOf = (row: MemoryEntry, source: string): NoteOptions => ({
  created: row.created,
  source,
  originProject: 'alder',
});
