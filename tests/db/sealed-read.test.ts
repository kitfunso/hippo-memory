import { describe, expect, it } from 'vitest';
import { copyFileSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { StoreBusyError } from '../../src/base/util/store-blocked.js';
import { connectWithFacts } from '../../src/db/connect.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { StoreRuntime } from '../../src/db/store-runtime.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';

function sealedCount(root: string, runtime: StoreRuntime): number {
  const { db } = connectWithFacts({ hippoRoot: root, runtime });
  try {
    const row = db.prepare('SELECT count(*) AS n FROM memories').get();
    return Number(row?.['n']);
  } finally {
    db.close();
  }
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
