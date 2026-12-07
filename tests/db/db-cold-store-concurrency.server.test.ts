// openHippoDb leaned on `PRAGMA busy_timeout` alone, which SQLite ignores for
// `PRAGMA journal_mode` and for a write upgrading a deferred read snapshot, so
// concurrent opens of a cold store died with errcode 5 / 517 (db.ts:2389,2435).
import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  closeHippoDb,
  getCurrentSchemaVersion,
  getSchemaVersion,
  isSqliteBusy,
  openHippoDb,
} from '../../src/db/index.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { both, forAll, int, pick } from '../_helpers/property.js';

let root: string;

afterEach(() => {
  removeDir(root);
});

const HOLDER = `
const { DatabaseSync } = require('node:sqlite');
const { workerData } = require('node:worker_threads');
const flag = new Int32Array(workerData.flag);
const db = new DatabaseSync(workerData.file);
db.exec('PRAGMA busy_timeout = 5000');
db.exec(workerData.begin);
db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
Atomics.store(flag, 0, 1);
Atomics.notify(flag, 0);
Atomics.wait(flag, 1, 0, workerData.holdMs);
db.exec('COMMIT');
db.close();
`;

async function openWhileHeld(dir: string, begin: string, holdMs: number): Promise<string> {
  const flag = new Int32Array(new SharedArrayBuffer(8));
  const workerData = { file: join(dir, 'hippo.db'), flag: flag.buffer, holdMs, begin };
  const holder = new Worker(HOLDER, { eval: true, workerData });
  let holderError = '';
  holder.on('error', (err) => {
    holderError = err.message;
  });
  const exited = new Promise<number>((resolve) => holder.once('exit', resolve));
  try {
    Atomics.wait(flag, 0, 0, 10_000);
    let opened = 'no open';
    try {
      const db = openHippoDb(dir);
      opened = getSchemaVersion(db) === getCurrentSchemaVersion() ? 'opened at the current schema' : 'opened short';
      closeHippoDb(db);
    } catch (err) {
      if (!isSqliteBusy(err)) throw err;
      opened = 'failed on the held lock';
    }
    return (await exited) === 0 ? opened : `holder failed: ${holderError}`;
  } finally {
    await holder.terminate();
  }
}

describe('openHippoDb on a cold store another opener holds', () => {
  it('waits out any lock another connection holds on a store that does not exist yet and reaches the current schema', async () => {
    root = mkdtempSync(join(tmpdir(), 'hippo-cold-held-'));
    let run = 0;
    const gen = both(pick(['BEGIN', 'BEGIN IMMEDIATE', 'BEGIN EXCLUSIVE']), int(10, 120));
    await forAll(103, 6, gen, async ([begin, holdMs]) => {
      const dir = join(root, `run-${run++}`);
      mkdirSync(dir);
      expect(await openWhileHeld(dir, begin, holdMs)).toBe('opened at the current schema');
    });
  });
});
