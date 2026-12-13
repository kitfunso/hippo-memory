// withTrialScope undoes every write; withWriteScope's busyWaitMs reaches the lock wait. Real SQLite; the lock holder is a child process.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Writable } from 'node:stream';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  closeHippoDb,
  openHippoDb,
  withReadSnapshot,
  withTrialScope,
  withWriteScope,
  type DatabaseSyncLike,
} from '../../src/db/index.js';
import { DEFAULT_BUSY_WAIT_MS, withWriteScopeOr } from '../../src/db/busy.js';
import { makeRoot } from '../_helpers/make-root.js';
import { both, forAll, int, pick } from '../_helpers/property.js';

let root: string;

beforeEach(() => {
  root = makeRoot('trial-scope');
});
afterEach(async () => {
  holderStdin?.end();
  await holder;
  holder = null;
  holderStdin = null;
  fs.rmSync(root, { recursive: true, force: true });
});

function metaCount(db: DatabaseSyncLike, key: string): number {
  return Number(
    (db.prepare('SELECT COUNT(*) AS n FROM meta WHERE key = ?').get(key) as { n: number | bigint })?.n ?? -1,
  );
}

function put(db: DatabaseSyncLike, key: string): void {
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run(key, 'v');
}

function withDb<T>(fn: (db: DatabaseSyncLike) => T): T {
  const db = openHippoDb(root);
  try {
    return fn(db);
  } finally {
    closeHippoDb(db);
  }
}

describe('withTrialScope', () => {
  it('leaves no write behind after a normal return, and hands back the result', () => {
    withDb((db) => {
      expect(
        withTrialScope(db, 'trial', () => {
          put(db, 'trial_key');
          return 7;
        }),
      ).toBe(7);
      expect(db.isTransaction).toBe(false);
      expect(metaCount(db, 'trial_key')).toBe(0);
    });
  });

  it('leaves no write behind after a throw, and rethrows the original error', () => {
    withDb((db) => {
      expect(() =>
        withTrialScope(db, 'trial', () => {
          put(db, 'trial_key');
          throw new Error('boom');
        }),
      ).toThrow('boom');
      expect(db.isTransaction).toBe(false);
      expect(metaCount(db, 'trial_key')).toBe(0);
    });
  });

  it('inside a write scope keeps the outer writes and drops the trial writes', () => {
    withDb((db) => {
      withWriteScope(db, 'outer', () => {
        put(db, 'outer_key');
        withTrialScope(db, 'trial', () => {
          put(db, 'trial_key');
        });
      });
      expect(metaCount(db, 'outer_key')).toBe(1);
      expect(metaCount(db, 'trial_key')).toBe(0);
    });
  });
});

const HOLDER = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2]);
db.exec('BEGIN IMMEDIATE');
const release = () => { db.exec('COMMIT'); db.close(); };
if (process.argv[3]) setTimeout(release, Number(process.argv[3]));
else process.stdin.once('end', release).resume();
process.stdout.write('held');
`;

let holder: Promise<void> | null = null;
let holderStdin: Writable | null = null;

/** Takes the write lock in another process until the test ends, or for `holdMs` when the waiter blocks this thread. */
async function holdWriteLock(holdMs?: number): Promise<void> {
  const script = path.join(root, 'holder.cjs');
  fs.writeFileSync(script, HOLDER);
  const args = [script, path.join(root, 'hippo.db'), ...(holdMs === undefined ? [] : [String(holdMs)])];
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  holderStdin = child.stdin;
  holder = new Promise<void>((resolve) => {
    child.on('close', () => resolve());
  });
  await new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.stdout.once('data', () => resolve());
  });
}

const TURNS = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2]);
require('node:readline')
  .createInterface({ input: process.stdin })
  .on('line', (line) => {
    const [word, ms] = line.split(' ');
    if (word === 'hold') {
      db.exec('BEGIN IMMEDIATE');
      console.log('held');
      return;
    }
    setTimeout(() => {
      db.exec('COMMIT');
      console.log('free ' + Date.now());
    }, Number(ms));
  })
  .on('close', () => db.close());
`;

function lockTaker() {
  const script = path.join(root, 'turns.cjs');
  fs.writeFileSync(script, TURNS);
  const child = spawn(process.execPath, [script, path.join(root, 'hippo.db')], { stdio: ['pipe', 'pipe', 'inherit'] });
  holderStdin = child.stdin;
  holder = new Promise<void>((resolve) => {
    child.on('close', () => resolve());
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const said = async (word: string): Promise<string> => {
    const next = await lines.next();
    const [first, rest = ''] = next.done === true ? [''] : next.value.split(' ');
    if (first !== word) {
      throw new Error(`the lock holder said ${next.done === true ? 'nothing' : next.value}, not ${word}`);
    }
    return rest;
  };
  return {
    hold: async (): Promise<void> => {
      child.stdin.write('hold\n');
      await said('held');
    },
    releaseAfter: (holdMs: number): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        child.stdin.write(`release ${holdMs}\n`, (error) => (error ? reject(error) : resolve()));
      }),
    freedAt: async (): Promise<number> => Number(await said('free')),
  };
}

async function writeBehindRelease(
  db: DatabaseSyncLike,
  turns: ReturnType<typeof lockTaker>,
  holdMs: number,
  { reads, key }: { reads: number; key: string },
): Promise<{ outcome: string; waited: boolean }> {
  await turns.hold();
  await turns.releaseAfter(holdMs);
  const startedAt = Date.now();
  let outcome: string;
  try {
    withWriteScope(db, 'takes_turns', () => {
      for (let i = 0; i < reads; i++) metaCount(db, key);
      put(db, key);
    });
    outcome = `landed ${metaCount(db, key)}`;
  } catch (error) {
    outcome = `failed: ${String(error)}`;
  }
  return { outcome, waited: (await turns.freedAt()) >= startedAt };
}

type Tried = { outcome: string; waited: boolean };
const ATTEMPTS = 3;

async function settleUncontended(attempt: (n: number) => Promise<Tried>, key: string): Promise<Tried> {
  for (let n = 0; n < ATTEMPTS; n++) {
    const tried = await attempt(n);
    if (tried.waited || !tried.outcome.startsWith('landed')) return tried;
  }
  throw new Error(`setup: ${key} started after the lock was released in all ${ATTEMPTS} attempts`);
}

describe('withWriteScope busyWaitMs', () => {
  it('waits out a lock held for a while when given a longer wait', async () => {
    const db = openHippoDb(root);
    try {
      db.exec('PRAGMA busy_timeout = 0');
      // The wait blocks this thread, so the lock goes on the holder's own clock while it waits.
      await holdWriteLock(600);
      withWriteScope(
        db,
        'waits',
        () => {
          put(db, 'waited_key');
        },
        { busyWaitMs: 10000 },
      );
      expect(metaCount(db, 'waited_key')).toBe(1);
    } finally {
      closeHippoDb(db);
    }
  });

  it('gives up once its clock passes the wait it names, or DEFAULT_BUSY_WAIT_MS, the busy_timeout an open sets, when it names none', async () => {
    const db = openHippoDb(root);
    let clock = 1_000_000;
    try {
      expect((db.prepare('PRAGMA busy_timeout').get() as { timeout: number })?.timeout).toBe(DEFAULT_BUSY_WAIT_MS);
      db.exec('PRAGMA busy_timeout = 0');
      await holdWriteLock();
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const named = pick([1, 250, 1000, 4999, 5000, 12000]);
      await forAll(0x5533, 4, both(named, pick([2500, 6000, 12000])), ([drawn, step]) => {
        for (const busyWaitMs of [undefined, drawn]) {
          let waits = 0;
          const wait = vi.spyOn(Atomics, 'wait').mockImplementation(() => {
            waits += 1;
            clock += step;
            return 'timed-out';
          });
          try {
            const attempt = (): void =>
              withWriteScope(
                db,
                'named_wait',
                () => {
                  put(db, 'named_key');
                },
                { busyWaitMs },
              );
            expect(attempt).toThrow(/locked|busy/i);
          } finally {
            wait.mockRestore();
          }
          expect(waits).toBe(Math.ceil((busyWaitMs ?? DEFAULT_BUSY_WAIT_MS) / step));
        }
      });
    } finally {
      vi.restoreAllMocks();
      closeHippoDb(db);
    }
  });

  it('waits its turn behind another process holding the write lock, however many reads come before its write', async () => {
    const db = openHippoDb(root);
    const turns = lockTaker();
    let turn = 0;
    try {
      await forAll(0x6909, 2, both(int(1, 3), pick([50, 100])), async ([drawnReads, holdMs]) => {
        const keys = [0, drawnReads].map((reads) => ({ reads, key: `turn_${turn++}_after_${reads}_reads` }));
        const outcomes: { key: string; outcome: string; waited: boolean }[] = [];
        for (const { reads, key } of keys) {
          const tried = await settleUncontended(
            (n) => writeBehindRelease(db, turns, holdMs, { reads, key: `${key}_${n}` }),
            key,
          );
          outcomes.push({ key, ...tried });
        }
        expect(outcomes).toEqual(keys.map(({ key }) => ({ key, outcome: 'landed 1', waited: true })));
      });
    } finally {
      closeHippoDb(db);
    }
  });

  it('retries only a write that landed after the release, and reports any failed write at once', async () => {
    const calls: number[] = [];
    const missed = (n: number): Promise<Tried> => {
      calls.push(n);
      return Promise.resolve({ outcome: 'landed 1', waited: false });
    };
    await expect(settleUncontended(missed, 'k')).rejects.toThrow(/^setup: k started after the lock was released/);
    expect(calls).toEqual([0, 1, 2]);
    calls.length = 0;
    const failed = (n: number): Promise<Tried> => {
      calls.push(n);
      return Promise.resolve({ outcome: 'failed: database is locked', waited: false });
    };
    await expect(settleUncontended(failed, 'k')).resolves.toEqual({
      outcome: 'failed: database is locked',
      waited: false,
    });
    expect(calls).toEqual([0]);
  });

  it('throws busy when the wait is 1 ms', async () => {
    const db = openHippoDb(root);
    try {
      db.exec('PRAGMA busy_timeout = 0');
      await holdWriteLock();
      const attempt = (): void =>
        withWriteScope(
          db,
          'short',
          () => {
            put(db, 'short_key');
          },
          { busyWaitMs: 1 },
        );
      expect(attempt).toThrow(/locked|busy/i);
      expect(db.isTransaction).toBe(false);
    } finally {
      closeHippoDb(db);
    }
  });
});

describe('withReadSnapshot', () => {
  it('shows the caller fn error when the commit also fails', () => {
    withDb((db) => {
      const marked = new Error('marked read failure');
      const attempt = (): void =>
        withReadSnapshot(db, () => {
          db.exec('ROLLBACK');
          throw marked;
        });
      expect(attempt).toThrow(marked);
    });
  });

  it('shows the commit error when fn returned and the commit fails', () => {
    withDb((db) => {
      const attempt = (): number =>
        withReadSnapshot(db, () => {
          db.exec('ROLLBACK');
          return 1;
        });
      expect(attempt).toThrow(/no transaction is active/i);
    });
  });
});

describe('scope names', () => {
  it('refuses a savepoint name that is not a plain identifier before any of it reaches SQL', () => {
    withDb((db) => {
      const hostile = "x; DELETE FROM meta WHERE key = 'kept'; SAVEPOINT y";
      withWriteScope(db, 'outer', () => {
        put(db, 'kept');
        expect(() => withWriteScope(db, hostile, () => 1)).toThrow(/savepoint name/);
        expect(() => withTrialScope(db, hostile, () => 1)).toThrow(/savepoint name/);
        expect(() => withWriteScopeOr(db, hostile, () => 1)).toThrow(/savepoint name/);
      });
      expect(metaCount(db, 'kept')).toBe(1);
    });
  });
});
