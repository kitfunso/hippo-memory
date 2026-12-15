import { describe, expect, it, vi } from 'vitest';
import fs, { copyFileSync, existsSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { StoreBusyError } from '../../src/base/util/store-blocked.js';
import { connectWithFacts, FILE_TICK_MS } from '../../src/db/connect.js';
import { DatabaseSync, type DatabaseSyncLike } from '../../src/db/sqlite.js';
import { RequestStores } from '../../src/db/request-stores.js';
import { StoreRuntime } from '../../src/db/store-runtime.js';
import { hippoHomeDir } from '../../src/host/agent-homes.js';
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

function keepStamp(file: string, until = Infinity): void {
  const kept = fs.statSync(file, { bigint: true });
  const real = fs.statSync;
  // SAFETY: the stand-in answers the one bigint stat of `file` with the stats it had until `until`, and passes every other call to the real statSync.
  const stand = ((at: fs.PathLike, opts?: fs.StatSyncOptions) =>
    at === file && opts?.bigint === true && Date.now() < until ? kept : real(at, opts)) as typeof fs.statSync;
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

describe('a sealed read of a closed store', () => {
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

  it('voids a read through a same-size write in the file-time tick of the write before it', async () => {
    const root = makeRoot('sealed-same-tick');
    const file = join(root, 'hippo.db');
    const start = sealedCount(root, new StoreRuntime({ sealed: true }));
    const now = Date.now();
    utimesSync(file, now / 1000, now / 1000);
    keepStamp(file, now + FILE_TICK_MS);
    const runtime = new StoreRuntime({ sealed: true });
    let runs = 0;
    try {
      const count = await runtime.steadyRead(() => {
        runs += 1;
        const n = sealedCount(root, runtime);
        if (runs === 1) writeEntry(root, createMemory('written in the tick of the write before the read'));
        return n;
      });
      expect({ count, runs }).toEqual({ count: start + 1, runs: 2 });
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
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
  it('answers busy when a closed store has a stray -shm that stays', async () => {
    const root = makeRoot('sealed-stray-shm-stays');
    writeEntry(root, createMemory('a row behind a stray shm'));
    writeFileSync(join(root, 'hippo.db-shm'), '');
    const runtime = new StoreRuntime({ sealed: true });
    let runs = 0;
    const read = runtime.steadyRead(() => {
      runs += 1;
      return sealedCount(root, runtime);
    });
    await expect(read).rejects.toBeInstanceOf(StoreBusyError);
    expect(runs).toBe(1);
  });
});

describe('a sealed open of a closed store, which opens it by an immutable file URI', () => {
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

  it.runIf(process.platform === 'win32')('opens a closed store on a UNC share, by both UNC spellings', ({ skip }) => {
    const root = makeRoot('sealed-unc');
    const share = `\\\\localhost\\${root.slice(0, 1)}$${root.slice(2)}`;
    skip(!existsSync(share), 'this machine shares no drive as localhost');
    const long = `\\\\?\\UNC\\localhost\\${root.slice(0, 1)}$${root.slice(2)}`;
    const counts = [share, long].map((at) => sealedCount(at, new StoreRuntime({ sealed: true })));
    expect(counts).toEqual([plainCount(root), plainCount(root)]);
  });
});
