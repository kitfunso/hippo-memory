import { describe, expect, it } from 'vitest';
import { copyFileSync, existsSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { queryObjects } from 'node:v8';
import { StoreBusyError } from '../../src/base/util/store-blocked.js';
import { connectWithFacts, immutableFileUri } from '../../src/db/connect.js';
import { DatabaseSync, type DatabaseSyncLike } from '../../src/db/sqlite.js';
import { StoreRuntime } from '../../src/db/store-runtime.js';
import { hippoHomeDir } from '../../src/host/agent-homes.js';
import { handlesOf } from '../_helpers/env-global-opens.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';

function countOn(db: DatabaseSyncLike): number {
  return Number(db.prepare('SELECT count(*) AS n FROM memories').get()?.['n']);
}

function sealedCount(root: string, runtime: StoreRuntime): number {
  const { db } = connectWithFacts({ hippoRoot: root, runtime, globalRoot: hippoHomeDir() });
  try {
    return countOn(db);
  } finally {
    db.close();
  }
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
});

describe('immutableFileUri', () => {
  it.runIf(process.platform === 'win32')(
    'puts a UNC share server in the path, since SQLite refuses a URI authority',
    () => {
      expect(immutableFileUri('\\\\Server\\Share\\a b\\hippo.db')).toBe(
        'file:////Server/Share/a%20b/hippo.db?immutable=1',
      );
      expect(immutableFileUri('\\\\localhost\\C$\\x\\hippo.db')).toBe('file:////localhost/C$/x/hippo.db?immutable=1');
      expect(immutableFileUri('\\\\?\\UNC\\server\\share\\hippo.db')).toBe(
        'file:////server/share/hippo.db?immutable=1',
      );
      expect(immutableFileUri('C:\\a#b\\hippo.db')).toBe('file:///C:/a%23b/hippo.db?immutable=1');
    },
  );

  it.skipIf(process.platform === 'win32')('escapes the characters SQLite reads as a query or a fragment', () => {
    expect(immutableFileUri('/srv/a#b?/hippo.db')).toBe('file:///srv/a%23b%3F/hippo.db?immutable=1');
  });

  it.runIf(process.platform === 'win32')('opens a closed store on a UNC share', ({ skip }) => {
    const root = makeRoot('sealed-unc');
    const share = `\\\\localhost\\${root.slice(0, 1)}$${root.slice(2)}`;
    skip(!existsSync(share), 'this machine shares no drive as localhost');
    const runtime = new StoreRuntime({ sealed: true });
    expect(sealedCount(share, runtime)).toBe(sealedCount(root, runtime));
  });
});
