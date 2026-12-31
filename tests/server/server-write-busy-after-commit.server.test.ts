// A busy store never fails a routed write that already committed, and a busy 503 always means nothing landed, so the thin client may replay it.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { StoreRuntime } from '../../src/db/store-runtime.js';
import nodeFs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { sqliteStore, storeFilesOf } from '../_helpers/env-global-opens.js';
import { portError } from '../../src/store/sqlite/runtime/port-errors.js';
import { openHippoDb, closeHippoDb, getHippoDbPath, isSqliteBusy, type DatabaseSyncLike } from '../../src/db/index.js';
import * as client from '../../src/surface/cli/client.js';
import { mcpErrorResponse } from '../../src/surface/mcp/server.js';
import { mintAdminKey } from '../_helpers/admin-server.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { updateStatsUnlessBusy, copyToGlobal } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { needsHippoDb } from '../_helpers/store-switch.js';
import { serveKeyed } from '../_helpers/keyed-server.js';
import { restubBeforeEach } from '../_helpers/restub-before-each.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';

afterAll(() => {
  vi.unstubAllEnvs();
});

// SAFETY: node:sqlite's DatabaseSync is the class db.ts wraps as DatabaseSyncLike.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (path: string) => DatabaseSyncLike;
};

/** A genuine SQLITE_BUSY from node:sqlite, so every check classifies it exactly as it would a held lock. */
function realBusyError(dir: string): Error {
  const file = join(dir, 'busy-probe.db');
  const holder = new DatabaseSync(file);
  holder.exec('CREATE TABLE IF NOT EXISTS t (x)');
  holder.exec('BEGIN IMMEDIATE');
  const other = new DatabaseSync(file);
  other.exec('PRAGMA busy_timeout = 0');
  try {
    other.exec('INSERT INTO t VALUES (1)');
  } catch (err) {
    if (err instanceof Error && isSqliteBusy(err)) return err;
    throw err;
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
    other.close();
  }
  throw new Error('expected SQLITE_BUSY from the probe');
}

function count(root: string, sql: string, ...params: string[]): number {
  const db = openHippoDb(root);
  try {
    // SAFETY: every caller selects a single COUNT(*) AS n column.
    return Number((db.prepare(sql).get(...params) as { n: number }).n);
  } finally {
    closeHippoDb(db);
  }
}

async function forgottenTotal(root: string): Promise<number> {
  return Number((await sqliteStore(root).reports.stats()).total_forgotten);
}

const STATS_KEYS = ['remembered', 'recalled', 'forgotten'] as const;

async function statsTotals(root: string): Promise<Record<(typeof STATS_KEYS)[number], number>> {
  const stats = await sqliteStore(root).reports.stats();
  return {
    remembered: Number(stats.total_remembered),
    recalled: Number(stats.total_recalled),
    forgotten: Number(stats.total_forgotten),
  };
}

/** Holds the store's write lock while `fn` runs, or until `fn` calls the release it is handed. */
async function withLockHeld<T>(root: string, fn: (release: () => void) => Promise<T>): Promise<T> {
  const holder = new DatabaseSync(getHippoDbPath(root));
  holder.exec('BEGIN IMMEDIATE');
  const release = (): void => {
    if (holder.isTransaction) holder.exec('ROLLBACK');
  };
  try {
    return await fn(release);
  } finally {
    release();
    holder.close();
  }
}

/** Runs a routed write with the lock held until the server has refused one try busy, so the client's retry lands it. */
async function landedOnRetry<T>(root: string, write: () => Promise<T>): Promise<{ result: T; statuses: number[] }> {
  const realFetch = globalThis.fetch;
  const statuses: number[] = [];
  const spy = vi.spyOn(globalThis, 'fetch');
  try {
    const result = await withLockHeld(root, (release) => {
      spy.mockImplementation(async (...args) => {
        const res = await realFetch(...args);
        statuses.push(res.status);
        if (res.status === 503) release();
        return res;
      });
      return write();
    });
    return { result, statuses };
  } finally {
    spy.mockRestore();
  }
}

describe('routed writes under a busy store', () => {
  let home: string;
  let globalHome: string;
  let url: string;
  let stop: () => Promise<void>;
  let busyErr: Error;
  let adminKey: string;

  beforeAll(async () => {
    home = makeRoot('busy-after-commit');
    globalHome = makeRoot('busy-after-commit-global', { init: false });
    vi.stubEnv('HIPPO_HOME', globalHome);
    initTestStore(globalHome);
    busyErr = realBusyError(home);
    // The local key is a member, which may not change a row it does not own, so forget and archive send an admin key.
    adminKey = mintAdminKey(home);
    const handle = await serveKeyed({ hippoRoot: home, port: 0 });
    url = handle.url;
    stop = handle.stop;
  });

  restubBeforeEach('HIPPO_HOME');

  afterAll(async () => {
    await stop();
  });

  it.skipIf(needsHippoDb('lock'))(
    'remember: a lock held across the first tries ends in one stored row, not an error or a duplicate',
    async () => {
      const { result, statuses } = await landedOnRetry(home, () =>
        client.postRemember(url, undefined, { content: 'remember-busy-canary', force: true }),
      );
      expect(statuses).toEqual([503, 200]);
      expect(result.id).toMatch(/^mem_[0-9a-f]+$/);
      expect(count(home, `SELECT COUNT(*) AS n FROM memories WHERE content = ?`, 'remember-busy-canary')).toBe(1);
      expect(count(home, `SELECT COUNT(*) AS n FROM memories WHERE id = ?`, result.id)).toBe(1);
    },
  );

  it.skipIf(needsHippoDb('lock'))(
    'forget: a lock held across the first tries ends in one removal counted once',
    async () => {
      const { id } = await client.postRemember(url, undefined, { content: 'forget-busy-canary', force: true });
      const before = await forgottenTotal(home);
      await expect(landedOnRetry(home, () => client.postForget(url, adminKey, id))).resolves.toEqual({
        result: { ok: true, id, marked: true },
        statuses: [503, 200],
      });
      expect(count(home, `SELECT COUNT(*) AS n FROM memories WHERE id = ?`, id)).toBe(0);
      expect(await forgottenTotal(home)).toBe(before + 1);
    },
  );

  it.skipIf(needsHippoDb('lock'))(
    'archiveRaw: a lock held across the first tries ends in one archive row',
    async () => {
      const { id } = await client.postRemember(url, undefined, {
        content: 'archive-busy-canary',
        kind: 'raw',
        force: true,
      });
      await expect(
        landedOnRetry(home, () => client.postArchiveRaw(url, adminKey, { id, reason: 'test' })),
      ).resolves.toMatchObject({
        result: { ok: true },
        statuses: [503, 200],
      });
      expect(count(home, `SELECT COUNT(*) AS n FROM raw_archive WHERE memory_id = ?`, id)).toBe(1);
      expect(count(home, `SELECT COUNT(*) AS n FROM memories WHERE id = ?`, id)).toBe(0);
    },
  );

  it.skipIf(needsHippoDb('lock'))(
    'promote: a held global lock ends in exactly one global copy and one promote audit row',
    async () => {
      const { id } = await client.postRemember(url, undefined, { content: 'promote-busy-canary', force: true });
      const { result, statuses } = await landedOnRetry(globalHome, () => client.postPromote(url, undefined, id));
      expect(statuses).toEqual([503, 200]);
      expect(count(globalHome, `SELECT COUNT(*) AS n FROM memories WHERE content = ?`, 'promote-busy-canary')).toBe(1);
      expect(
        count(
          globalHome,
          `SELECT COUNT(*) AS n FROM audit_log WHERE op = 'promote' AND target_id = ?`,
          result.globalId,
        ),
      ).toBe(1);
    },
  );

  it('the stats counter after a committed removal skips a busy store with one warning instead of throwing', async () => {
    const before = await forgottenTotal(home);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await withLockHeld(home, async () => {
        updateStatsUnlessBusy(storeFilesOf(home, { busyWaitMs: 50 }), { forgotten: 1 }, 'removed m1');
      });
      expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toMatch(
        /warn: removed m1, but the store was busy.* errorClass=Error/,
      );
    } finally {
      stderr.mockRestore();
    }
    expect(await forgottenTotal(home)).toBe(before);
  });

  it('a saved memory and a finished recall keep their answer when only the counter meets a busy store', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const store = sqliteStore(home, { busyWaitMs: 50 });
    try {
      await store.entriesByIds([], 'default');
      await withLockHeld(home, async () => {
        await expect(store.bumpRemembered(1)).resolves.toBeUndefined();
        await expect(store.bumpRecallStats(3)).resolves.toBeUndefined();
      });
    } finally {
      await store.close();
      stderr.mockRestore();
    }
  });

  it('a stats increment a busy store refused is added to the next update for that root', async () => {
    // The store runtime holds the refused increment, as a CLI or server process's does.
    const runtime = new StoreRuntime();
    try {
      const before = await forgottenTotal(home);
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        await withLockHeld(home, async () => {
          updateStatsUnlessBusy(storeFilesOf(home, { runtime, busyWaitMs: 50 }), { forgotten: 2 }, 'removed m2');
        });
      } finally {
        stderr.mockRestore();
      }
      expect(await forgottenTotal(home)).toBe(before);
      updateStatsUnlessBusy(storeFilesOf(home, { runtime }), { forgotten: 1 }, 'removed m3');
      expect(await forgottenTotal(home)).toBe(before + 3);
      updateStatsUnlessBusy(storeFilesOf(home, { runtime }), { forgotten: 1 }, 'removed m4');
      expect(await forgottenTotal(home)).toBe(before + 4);
    } finally {
      await runtime.dispose();
    }
  });

  it('lands every stats increment once, whichever of them a busy store refused first', async () => {
    const steps = arr(both(both(pick(STATS_KEYS), int(1, 3)), pick([true, false])), 1, 3);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await forAll(0x3903, 4, steps, async (run) => {
        const runtime = new StoreRuntime();
        try {
          const start = await statsTotals(home);
          const held = { remembered: 0, recalled: 0, forgotten: 0 };
          const landed = { remembered: 0, recalled: 0, forgotten: 0 };
          const seen: Record<string, number>[] = [];
          const expected: Record<string, number>[] = [];
          for (const [[name, amount], busy] of run) {
            const update = () =>
              updateStatsUnlessBusy(
                storeFilesOf(home, { runtime, busyWaitMs: 20 }),
                { [name]: amount },
                'removed a row',
              );
            held[name] += amount;
            if (busy) {
              await withLockHeld(home, async () => update());
            } else {
              update();
              for (const key of STATS_KEYS) {
                landed[key] += held[key];
                held[key] = 0;
              }
            }
            const now = await statsTotals(home);
            seen.push(Object.fromEntries(STATS_KEYS.map((key) => [key, now[key] - start[key]])));
            expected.push({ ...landed });
          }
          expect(seen).toEqual(expected);
        } finally {
          await runtime.dispose();
        }
      });
    } finally {
      stderr.mockRestore();
    }
  });

  describe.skipIf(needsHippoDb('lock'))('a removal the store committed', () => {
    it('a forget or archive the store committed returns ok when the store turns busy right after the commit', async () => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const realRemove = nodeFs.unlinkSync;
      const holder = new DatabaseSync(getHippoDbPath(home));
      let armed = '';
      const remove = vi.spyOn(nodeFs, 'unlinkSync').mockImplementation((file) => {
        realRemove(file);
        if (armed !== '' && basename(String(file)) === `${armed}.md` && !holder.isTransaction) {
          holder.exec('BEGIN IMMEDIATE');
        }
      });
      syncBuiltinESMExports();
      const removals = ['forget', 'archiveRaw'] as const;
      const texts = ['the nightly export lands in the eu bucket', 'the release train leaves every other tuesday'];
      try {
        await forAll(0x7303, 2, both(pick([1, 20, 60]), pick(texts)), async ([busyWaitMs, text]) => {
          const store = sqliteStore(home, { busyWaitMs });
          const seen = [];
          for (const removal of removals) {
            const entry = createMemory(`${removal}: ${text}`, removal === 'archiveRaw' ? { kind: 'raw' } : {});
            await store.entryWrites.writeEntry({ entry, actor: 'cli' });
            const target = { id: entry.id, tenantId: 'default', actor: 'cli', role: 'admin', ownScope: null } as const;
            armed = entry.id;
            const removed =
              removal === 'forget'
                ? store.entryWrites.forget(target)
                : store.entryWrites.archiveRaw({ ...target, reason: 'busy after commit' });
            const outcome = await removed.then(() => 'ok', String);
            armed = '';
            const lockTaken = holder.isTransaction;
            if (holder.isTransaction) holder.exec('ROLLBACK');
            const left = count(home, `SELECT COUNT(*) AS n FROM memories WHERE id = ?`, entry.id);
            seen.push({ removal, outcome, lockTaken, left });
          }
          expect(seen).toEqual(removals.map((removal) => ({ removal, outcome: 'ok', lockTaken: true, left: 0 })));
        });
      } finally {
        if (holder.isTransaction) holder.exec('ROLLBACK');
        holder.close();
        remove.mockRestore();
        syncBuiltinESMExports();
        stderr.mockRestore();
      }
    });
  });

  it.skipIf(needsHippoDb('lock'))(
    'promote: a busy audit write rolls back the global copy, so a failed promote leaves nothing to duplicate',
    async () => {
      const { id } = await client.postRemember(url, undefined, { content: 'promote-audit-busy-canary', force: true });
      const globalDb = openHippoDb(globalHome);
      try {
        globalDb.exec(
          `CREATE TRIGGER fail_promote_audit BEFORE INSERT ON audit_log WHEN NEW.op = 'promote' BEGIN SELECT RAISE(ABORT, 'forced promote audit failure'); END`,
        );
      } finally {
        closeHippoDb(globalDb);
      }
      await expect(copyToGlobal(home, id)).rejects.toThrow(/forced promote audit failure/);
      expect(
        count(globalHome, `SELECT COUNT(*) AS n FROM memories WHERE content = ?`, 'promote-audit-busy-canary'),
      ).toBe(0);
    },
  );

  it('MCP: a busy store answers with a retry message, not the generic internal error', () => {
    // The adapter hands a driver busy code to every layer above it as the port's error.
    expect(mcpErrorResponse(7, portError(busyErr))).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32603, message: expect.stringMatching(/store busy.*retry/) },
    });
  });
});
