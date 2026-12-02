import { describe, expect, it, vi } from 'vitest';
import fs, {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { queryObjects } from 'node:v8';
import { StoreBusyError } from '../../src/base/util/store-blocked.js';
import { connectWithFacts } from '../../src/db/connect.js';
import { DatabaseSync, type DatabaseSyncLike } from '../../src/db/sqlite.js';
import { RequestStores } from '../../src/db/request-stores.js';
import { StoreRuntime } from '../../src/db/store-runtime.js';
import { hippoHomeDir } from '../../src/host/agent-homes.js';
import { CONNECTION_ROLES, connectionSites, roleProblem } from '../_helpers/connection-census.js';
import { handlesOf } from '../_helpers/env-global-opens.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';

function countOn(db: DatabaseSyncLike): number {
  return Number(db.prepare('SELECT count(*) AS n FROM memories').get()?.['n']);
}

function agedCopy(file: string, label: string): string {
  const backup = join(makeRoot(label, { init: false }), 'hippo.db');
  copyFileSync(file, backup);
  const aged = new DatabaseSync(backup);
  try {
    aged.exec('PRAGMA user_version = 1');
  } finally {
    aged.close();
  }
  return backup;
}

function keepStamp(file: string): void {
  const kept = fs.statSync(file, { bigint: true });
  const real = fs.statSync;
  // SAFETY: the stand-in answers the one bigint stat of `file` with the stats it had, and passes every other call to the real statSync.
  const stand = ((at: fs.PathLike, opts?: fs.StatSyncOptions) =>
    at === file && opts?.bigint === true ? kept : real(at, opts)) as typeof fs.statSync;
  vi.spyOn(fs, 'statSync').mockImplementation(stand);
  syncBuiltinESMExports();
}

function restoreAfterStatCheck(file: string, from: string): void {
  const bytes = readFileSync(from);
  const real = fs.statSync;
  let calls = 0;
  // SAFETY: the stand-in passes every call to the real statSync; around the second and third bigint stats of `file` it starts, then finishes, a restore of `from` over it.
  const stand = ((at: fs.PathLike, opts?: fs.StatSyncOptions) => {
    if (at !== file || opts?.bigint !== true) return real(at, opts);
    calls += 1;
    if (calls === 3) writeFileSync(file, bytes);
    const stat = real(at, opts);
    if (calls === 2) writeFileSync(file, Buffer.alloc(bytes.length));
    return stat;
  }) as typeof fs.statSync;
  vi.spyOn(fs, 'statSync').mockImplementation(stand);
  syncBuiltinESMExports();
}

function fileHash(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function fileMark(file: string): string {
  const { size, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
  return `${size} ${mtimeNs} ${ctimeNs} ${fileHash(file)}`;
}

function plainCount(root: string): number {
  const db = new DatabaseSync(join(root, 'hippo.db'), { readOnly: true });
  try {
    return countOn(db);
  } finally {
    db.close();
  }
}

function sealedCount(root: string, runtime: StoreRuntime): number {
  const { db } = connectWithFacts({ hippoRoot: root, runtime, globalRoot: hippoHomeDir() });
  try {
    return countOn(db);
  } finally {
    db.close();
  }
}

async function steadyCount(root: string, during: () => void = () => undefined): Promise<number> {
  const runtime = new StoreRuntime({ sealed: true });
  return runtime.steadyRead(() => {
    const { db } = connectWithFacts({ hippoRoot: root, runtime, globalRoot: hippoHomeDir() });
    try {
      during();
      return countOn(db);
    } finally {
      db.close();
    }
  });
}

function folderMarks(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root).map((name) => {
      const at = join(root, name);
      return [name, statSync(at).isFile() ? fileMark(at) : 'folder'];
    }),
  );
}

async function readAndClose(root: string): Promise<void> {
  const runtime = new StoreRuntime({ sealed: true });
  await runtime.steadyRead(() => {
    runtime.held.writeOrHold(root, 'mirror', () => undefined);
    runtime.held.writeOrHold(root, 'mirror', () => undefined);
    return sealedCount(root, runtime);
  });
  runtime.closeNow();
}

describe('a sealed read of a closed store', () => {
  it('voids a read the store changed under and runs it again, then is busy when it changes every run', async () => {
    const root = makeRoot('sealed-read');
    const runtime = new StoreRuntime({ sealed: true });
    const start = sealedCount(root, runtime);
    let runs = 0;
    const counted = await runtime.steadyRead(() => {
      runs += 1;
      const n = sealedCount(root, runtime);
      if (runs === 1) writeEntry(root, createMemory('written while the first read ran'));
      return n;
    });
    expect({ runs, counted }).toEqual({ runs: 2, counted: start + 1 });
    const moving = runtime.steadyRead(() => {
      const n = sealedCount(root, runtime);
      writeEntry(root, createMemory(`written after a read of ${n}`));
      return n;
    });
    await expect(moving).rejects.toBeInstanceOf(StoreBusyError);
  });

  it('voids an in-process read through the store handles the store changed under, then is busy when it changes every run', async () => {
    const root = makeRoot('sealed-handles');
    const { on, onAsync } = handlesOf(root, { runtime: new StoreRuntime({ sealed: true }) });
    const start = on(countOn);
    let runs = 0;
    const counted = on((db) => {
      runs += 1;
      const n = countOn(db);
      if (runs === 1) writeEntry(root, createMemory('written while the first in-process read ran'));
      return n;
    });
    expect({ runs, counted }).toEqual({ runs: 2, counted: start + 1 });
    const moving = onAsync((db) => {
      const n = countOn(db);
      writeEntry(root, createMemory(`written after an in-process read of ${n}`));
      return Promise.resolve(n);
    });
    await expect(moving).rejects.toBeInstanceOf(StoreBusyError);
  });

  it.each(['on', 'onAsync'] as const)(
    'leaves the retries to the job read a store worker wraps around %s, so two changed runs are busy',
    async (call) => {
      const root = makeRoot('sealed-nested');
      const runtime = new StoreRuntime({ sealed: true });
      const { on, onAsync } = handlesOf(root, { runtime });
      let runs = 0;
      const changing = (db: DatabaseSyncLike): number => {
        runs += 1;
        const n = countOn(db);
        if (runs <= 2) writeEntry(root, createMemory(`written during run ${runs}`));
        return n;
      };
      const job = runtime.steadyRead(async () => {
        const direct = sealedCount(root, runtime);
        const n = call === 'on' ? on(changing) : await onAsync((db) => Promise.resolve(changing(db)));
        return Math.min(direct, n);
      });
      await expect(job).rejects.toBeInstanceOf(StoreBusyError);
      expect(runs).toBe(2);
    },
  );

  it("keeps two steady reads that run at the same time inside another runtime's read from voiding each other", async () => {
    const changing = makeRoot('sealed-apart-changing');
    const quiet = makeRoot('sealed-apart-quiet');
    const outer = new StoreRuntime({ sealed: true });
    const runtime = new StoreRuntime({ sealed: true });
    let quietOpened = (): void => undefined;
    const opened = new Promise<void>((resolve) => {
      quietOpened = resolve;
    });
    let changingWritten = (): void => undefined;
    const written = new Promise<void>((resolve) => {
      changingWritten = resolve;
    });
    const runs = { changing: 0, quiet: 0 };
    await outer.steadyRead(() =>
      Promise.all([
        runtime.steadyRead(async () => {
          runs.quiet += 1;
          const n = sealedCount(quiet, runtime);
          if (runs.quiet === 1) {
            quietOpened();
            await written;
          }
          return n;
        }),
        runtime.steadyRead(async () => {
          runs.changing += 1;
          if (runs.changing === 1) await opened;
          const n = sealedCount(changing, runtime);
          if (runs.changing === 1) {
            writeEntry(changing, createMemory('written while the quiet read waits'));
            changingWritten();
          }
          return n;
        }),
      ]),
    );
    expect(runs).toEqual({ changing: 2, quiet: 1 });
  });

  it("keeps a runtime's checks on its own steady read while another runtime reads inside it", async () => {
    const root = makeRoot('sealed-outer');
    const other = makeRoot('sealed-between');
    const outer = new StoreRuntime({ sealed: true });
    const between = new StoreRuntime({ sealed: true });
    const { on } = handlesOf(root, { runtime: outer });
    const start = sealedCount(root, outer);
    let runs = 0;
    const counted = await outer.steadyRead(() =>
      between.steadyReadNow(() => {
        runs += 1;
        sealedCount(other, between);
        const n = Math.min(sealedCount(root, outer), on(countOn));
        if (runs === 1) writeEntry(root, createMemory('written after the outer store was read'));
        return n;
      }),
    );
    expect({ runs, counted }).toEqual({ runs: 2, counted: start + 1 });
  });

  it('keeps no runtime alive in the scope of its reads once it closes', async () => {
    const root = makeRoot('sealed-many');
    const alive = queryObjects(StoreRuntime, { format: 'count' });
    for (let i = 0; i < 20; i++) await readAndClose(root);
    expect(queryObjects(StoreRuntime, { format: 'count' })).toBe(alive);
  });

  it('reads a store replaced by a same-size backup as the backup, its older schema included', async () => {
    const root = makeRoot('sealed-replace');
    const file = join(root, 'hippo.db');
    const backup = join(makeRoot('sealed-replace-backup', { init: false }), 'hippo.db');
    copyFileSync(file, backup);
    const aged = new DatabaseSync(backup);
    try {
      aged.exec('PRAGMA user_version = 1');
    } finally {
      aged.close();
    }
    const still = Math.floor(Date.now() / 1000) - 60;
    utimesSync(file, still, still);
    const stamped = statSync(file, { bigint: true });
    const runtime = new StoreRuntime({ sealed: true });
    let runs = 0;
    const read = runtime.steadyRead(() => {
      runs += 1;
      const n = sealedCount(root, runtime);
      if (runs === 1) {
        copyFileSync(backup, file);
        utimesSync(file, still, still);
        const replaced = statSync(file, { bigint: true });
        expect([replaced.size, replaced.mtimeNs]).toEqual([stamped.size, stamped.mtimeNs]);
      }
      return n;
    });
    await expect(read).rejects.toThrow(/older than this hippo/);
    expect(runs).toBe(2);
  });

  it('reads a store a same-size backup was copied over as the backup, when the copy keeps every file attribute', async () => {
    const root = makeRoot('sealed-restore');
    const file = join(root, 'hippo.db');
    const backup = agedCopy(file, 'sealed-restore-backup');
    const runtime = new StoreRuntime({ sealed: true });
    let runs = 0;
    keepStamp(file);
    try {
      const read = runtime.steadyRead(() => {
        runs += 1;
        const n = sealedCount(root, runtime);
        if (runs === 1) copyFileSync(backup, file);
        return n;
      });
      await expect(read).rejects.toThrow(/older than this hippo/);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(runs).toBe(2);
  });
});

describe('a sealed open on a session that lives across requests', () => {
  it('reads a store made after the session read it missing, on the next use of that session', () => {
    const root = makeRoot('sealed-made-later');
    writeEntry(root, createMemory('a row in a store that is not there yet'));
    const file = join(root, 'hippo.db');
    renameSync(file, `${file}.away`);
    const session = new RequestStores({ runtime: new StoreRuntime({ sealed: true }) });
    const { on } = handlesOf(root, { session });
    try {
      const missing = on(countOn);
      renameSync(`${file}.away`, file);
      expect([missing, on(countOn)]).toEqual([0, 1]);
    } finally {
      session.close();
    }
  });

  it("keeps no connection to a store a writer holds open once a use ends, so the writer's close removes the WAL", () => {
    const root = makeRoot('sealed-live-closed');
    const file = join(root, 'hippo.db');
    const writer = new DatabaseSync(file);
    const session = new RequestStores({ runtime: new StoreRuntime({ sealed: true }) });
    try {
      countOn(writer);
      expect(existsSync(`${file}-wal`)).toBe(true);
      handlesOf(root, { session }).on(countOn);
    } finally {
      writer.close();
    }
    expect([existsSync(`${file}-wal`), existsSync(`${file}-shm`)]).toEqual([false, false]);
    session.close();
  });
});

describe('what a sealed read opens and leaves in the store folder', () => {
  it('opens no connection without readOnly on the sealed read path', async () => {
    const root = makeRoot('sealed-census');
    writeEntry(root, createMemory('a row read under the connection census'));
    const count = await steadyCount(root);
    const sites = connectionSites();
    const sealedScopes = new Set(['sealedOpen', 'sealedStore', 'headerOf', 'emptyReadOnlyStore', 'readOnlyStore']);
    const sealed = sites.filter((site) => {
      if (site.file !== 'src/db/connect.ts') return false;
      const scope = site.key.slice('src/db/connect.ts:'.length).split(/[>#]/, 1)[0] ?? '';
      return sealedScopes.has(scope);
    });
    const problems: string[] = [];
    for (const site of sites) {
      const problem = roleProblem(site, CONNECTION_ROLES.get(site.key));
      if (problem !== undefined) problems.push(`${site.key}: ${problem}`);
      if (sealed.includes(site) && !site.memory && !site.readOnly) {
        problems.push(`${site.key} (${site.where}): sealed path opened without readOnly`);
      }
    }
    const hasSealedOpen = sealed.some((site) => site.key === 'src/db/connect.ts:sealedOpen#1');
    expect({ count, hasSealedOpen, problems }).toEqual({ count: 1, hasSealedOpen: true, problems: [] });
  });

  it('never writes a racing commit into hippo.db when a writer commits and closes during the read', async () => {
    const root = makeRoot('sealed-writer-race');
    writeEntry(root, createMemory('a row the read keeps'));
    const file = join(root, 'hippo.db');
    const writer = new DatabaseSync(file);
    try {
      countOn(writer);
      const beforeHash = fileHash(file);
      const count = await steadyCount(root, () => {
        writer.exec("INSERT INTO meta(key, value) VALUES ('race', '1')");
        writer.close();
      });
      const wal = `${file}-wal`;
      const frames = existsSync(wal) && statSync(wal).size > 0;
      const sameHash = fileHash(file) === beforeHash;
      expect({ count, frames, sameHash }).toEqual({ count: 1, frames: true, sameHash: true });
    } finally {
      if (writer.isOpen !== false) writer.close();
    }
  });

  it('reads a missing store as empty and creates no file in its folder', async () => {
    const root = makeRoot('sealed-missing', { init: false });
    const before = folderMarks(root);
    const count = await steadyCount(root);
    expect({ count, files: folderMarks(root) }).toEqual({ count: 0, files: before });
  });

  it('reads a store with no -wal through the immutable open and gains no files', async () => {
    const root = makeRoot('sealed-closed-files');
    writeEntry(root, createMemory('a row of a closed store'));
    const before = folderMarks(root);
    let during: Record<string, string> | undefined;
    const count = await steadyCount(root, () => {
      during = folderMarks(root);
    });
    const walBefore = 'hippo.db-wal' in before;
    const shmBefore = 'hippo.db-shm' in before;
    const expected = { count: 1, walBefore: false, shmBefore: false, during: before, after: before };
    expect({ count, walBefore, shmBefore, during, after: folderMarks(root) }).toEqual(expected);
  });
});

describe('a sealed open of a closed store, which opens it by an immutable file URI', () => {
  it('reads again when a restore shrinks the store while a sealed connection is open on it', async () => {
    const root = makeRoot('sealed-shrink');
    const file = join(root, 'hippo.db');
    const backup = join(makeRoot('sealed-shrink-backup', { init: false }), 'hippo.db');
    copyFileSync(file, backup);
    for (let i = 0; i < 40; i++) writeEntry(root, createMemory(`shrink row ${i} ${'x'.repeat(2000)}`));
    const grown = statSync(file).size;
    const runtime = new StoreRuntime({ sealed: true });
    let runs = 0;
    const count = await runtime.steadyRead(() => {
      runs += 1;
      const { db } = connectWithFacts({ hippoRoot: root, runtime, globalRoot: hippoHomeDir() });
      try {
        const first = countOn(db);
        if (runs === 1) writeFileSync(file, readFileSync(backup));
        return first + countOn(db);
      } finally {
        db.close();
      }
    });
    expect({ count, runs, shrank: statSync(file).size < grown }).toEqual({ count: 0, runs: 2, shrank: true });
  });

  it('reads again when a restore that starts after the stat check makes the header probe fail', async () => {
    const root = makeRoot('sealed-restore-mid-check');
    const file = join(root, 'hippo.db');
    writeEntry(root, createMemory('a row the restore brings back'));
    const backup = join(makeRoot('sealed-restore-mid-check-backup', { init: false }), 'hippo.db');
    copyFileSync(file, backup);
    const still = Math.floor(Date.now() / 1000) - 60;
    utimesSync(file, still, still);
    const runtime = new StoreRuntime({ sealed: true });
    let runs = 0;
    restoreAfterStatCheck(file, backup);
    try {
      const count = await runtime.steadyRead(() => {
        runs += 1;
        return sealedCount(root, runtime);
      });
      expect({ count, runs }).toEqual({ count: 1, runs: 2 });
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
  });

  it('reads the store file through SQLite alone, so no other descriptor can drop the locks SQLite holds on it', async () => {
    const root = makeRoot('sealed-sqlite-only');
    const file = join(root, 'hippo.db');
    const opens = vi.spyOn(fs, 'openSync');
    syncBuiltinESMExports();
    try {
      const runtime = new StoreRuntime({ sealed: true });
      expect(await runtime.steadyRead(() => sealedCount(root, runtime))).toBe(plainCount(root));
      expect(opens.mock.calls.filter(([at]) => String(at) === file)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
  });

  it('opens a store whose folder name has a space, a # and, off Windows, a ?', () => {
    const root = makeRoot(process.platform === 'win32' ? 'sealed a#b' : 'sealed a#b?');
    writeEntry(root, createMemory('a row in a folder whose name a URI must escape'));
    expect(sealedCount(root, new StoreRuntime({ sealed: true }))).toBe(plainCount(root));
  });

  it.runIf(process.platform === 'win32')('opens a closed store on a UNC share, by both UNC spellings', ({ skip }) => {
    const root = makeRoot('sealed-unc');
    const share = `\\\\localhost\\${root.slice(0, 1)}$${root.slice(2)}`;
    skip(!existsSync(share), 'this machine shares no drive as localhost');
    const long = `\\\\?\\UNC\\localhost\\${root.slice(0, 1)}$${root.slice(2)}`;
    const counts = [share, long].map((at) => sealedCount(at, new StoreRuntime({ sealed: true })));
    expect(counts).toEqual([plainCount(root), plainCount(root)]);
  });
});
