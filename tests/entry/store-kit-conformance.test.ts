// The conformance suite hippo-memory/store-kit ships passes on hippo.db's store and on the smallest store.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConnectorEvent } from '../../src/base/ports/store.js';
import type { HippoStore } from '../../src/base/ports/store-index.js';
import { DeliveryHeldError, runStoreConformance } from '../../src/entry/store-kit.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import { portOnlyStore } from '../_helpers/port-only-store.js';
import { runPackagedConformance } from '../_helpers/store-conformance.js';

runPackagedConformance();

const FROZEN_AT = '2026-03-01T12:00:00.000Z';
const AUDIT_GROUPS = ['store conformance: audit reads', 'store conformance: audit actor match'];
const OTHER_GROUPS = ['store conformance: key writes', 'store conformance: held writes'];
const TIED_STORES = [
  ['sqliteStore', (): HippoStore => sqliteStore(makeRoot('tied-conformance'))],
  ['the port-only store', (): HippoStore => portOnlyStore(makeRoot('tied-conformance'))],
] as const;
const kept: string[] = [];
const dropped: string[] = [];

describe('the audit groups with every row on one timestamp', () => {
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FROZEN_AT));
  });
  afterAll(() => {
    vi.useRealTimers();
  });
  describe.each(TIED_STORES)('%s', (_name, open) => {
    it('stamps every row at the frozen instant', async () => {
      const store = await open();
      try {
        await store.appendAuditEvents([{ tenantId: 'tied', actor: 'a', op: 'remember' }]);
        await store.appendAuditEvents([{ tenantId: 'tied', actor: 'a', op: 'remember' }]);
        const rows = await store.auditLog.listAuditEvents({ tenantId: 'tied' });
        expect(rows.map((row) => row.ts)).toEqual([FROZEN_AT, FROZEN_AT]);
      } finally {
        await store.close();
      }
    });
    runStoreConformance(
      {
        describe: (name, body) => {
          if (!name.startsWith('store conformance: audit')) {
            dropped.push(name);
            return;
          }
          kept.push(name);
          describe(name, body);
        },
        it,
        expect,
      },
      open,
    );
  });
  it('registers exactly the audit groups of the suite on each store, and drops the others', () => {
    expect(kept).toEqual(TIED_STORES.flatMap(() => AUDIT_GROUPS));
    expect(dropped).toEqual(TIED_STORES.flatMap(() => OTHER_GROUPS));
  });
});

const HELD_GROUP = 'store conformance: held writes';
const WRITE_CHECK = 'takes the hold in the write, and a held key stops each write with DeliveryHeldError';
const DUPLICATE_CHECK = 'takes the hold on a write that answers duplicate, so a copy under the same key is held';

async function heldChecks(open: () => HippoStore): Promise<{ ran: number; failed: string[] }> {
  const checks: Array<[string, () => Promise<void>]> = [];
  runStoreConformance(
    {
      describe: (name, body) => {
        if (name === HELD_GROUP) body();
      },
      it: (name, body) => {
        checks.push([name, body]);
      },
      expect,
    },
    open,
  );
  const failed: string[] = [];
  for (const [name, body] of checks) {
    try {
      await body();
    } catch {
      failed.push(name);
    }
  }
  return { ran: checks.length, failed };
}

type SqliteStore = ReturnType<typeof sqliteStore>;

function reversed<T extends object>(value: T): T {
  // SAFETY: the same fields of `value`, listed in reverse order.
  return Object.fromEntries(Object.entries(value).reverse()) as T;
}

function reverseHeldResults(store: SqliteStore): HippoStore {
  const held = store.heldWrites;
  return {
    ...store,
    heldWrites: {
      ...held,
      writeConnectorEntry: async (write, claim) => reversed(await held.writeConnectorEntry(write, claim)),
      markEventSeen: async (event, deleted, claim) => reversed(await held.markEventSeen(event, deleted, claim)),
    },
  };
}

function plainHeldRefusals(store: SqliteStore): HippoStore {
  const held = store.heldWrites;
  const plain = async <R>(run: () => Promise<R>): Promise<R> => {
    try {
      return await run();
    } catch (err) {
      if (!(err instanceof DeliveryHeldError)) throw err;
      throw Object.assign(new Error(err.message), { name: 'DeliveryHeldError' });
    }
  };
  return {
    ...store,
    heldWrites: {
      writeConnectorEntry: (write, claim) => plain(() => held.writeConnectorEntry(write, claim)),
      archiveConnectorEntry: (archive, claim) => plain(() => held.archiveConnectorEntry(archive, claim)),
      markEventSeen: (event, deleted, claim) => plain(() => held.markEventSeen(event, deleted, claim)),
      parkDeadLetter: (letter, claim) => plain(() => held.parkDeadLetter(letter, claim)),
    },
  };
}

async function loggedBeforeRefusal<R>(
  store: SqliteStore,
  event: ConnectorEvent | undefined,
  run: () => Promise<R>,
): Promise<R> {
  try {
    return await run();
  } catch (err) {
    if (event && err instanceof DeliveryHeldError) await store.connectorEvents.markEventSeen(event);
    throw err;
  }
}

function loggingRefusedWrite(store: SqliteStore): HippoStore {
  const held = store.heldWrites;
  return {
    ...store,
    heldWrites: {
      ...held,
      writeConnectorEntry: (write, claim) =>
        loggedBeforeRefusal(store, write.event, () => held.writeConnectorEntry(write, claim)),
    },
  };
}

function loggingRefusedArchive(store: SqliteStore): HippoStore {
  const held = store.heldWrites;
  return {
    ...store,
    heldWrites: {
      ...held,
      archiveConnectorEntry: (archive, claim) =>
        loggedBeforeRefusal(store, archive.event, () => held.archiveConnectorEntry(archive, claim)),
    },
  };
}

function loggingRefusedMark(store: SqliteStore): HippoStore {
  const held = store.heldWrites;
  return {
    ...store,
    heldWrites: {
      ...held,
      markEventSeen: (event, deleted, claim) =>
        loggedBeforeRefusal(store, event, () => held.markEventSeen(event, deleted, claim)),
    },
  };
}

function holdPerTenant(store: SqliteStore): HippoStore {
  const held = store.heldWrites;
  const firstTenant = new Map<string, string>();
  return {
    ...store,
    heldWrites: {
      ...held,
      archiveConnectorEntry: (archive, claim) => {
        const owner = firstTenant.get(claim.key) ?? archive.tenantId;
        firstTenant.set(claim.key, owner);
        const key = owner === archive.tenantId ? claim.key : `${archive.tenantId}:${claim.key}`;
        return held.archiveConnectorEntry(archive, { ...claim, key });
      },
    },
  };
}

function parkedIdZero(store: SqliteStore): HippoStore {
  const held = store.heldWrites;
  return {
    ...store,
    heldWrites: {
      ...held,
      parkDeadLetter: async (letter, claim) => {
        await held.parkDeadLetter(letter, claim);
        return 0;
      },
    },
  };
}

describe('the held write checks compare fields, the error class, the event log, the tenant and the parked id', () => {
  const open = (wrap: (store: SqliteStore) => HippoStore) => (): HippoStore =>
    wrap(sqliteStore(makeRoot('held-conformance')));

  it('passes a store whose held results list their keys in reverse order', async () => {
    const { ran, failed } = await heldChecks(open(reverseHeldResults));
    expect(ran).toBeGreaterThan(0);
    expect(failed).toEqual([]);
  });

  it('passes a store whose held refusal is a DeliveryHeldError', async () => {
    const { ran, failed } = await heldChecks(open((store) => store));
    expect(ran).toBeGreaterThan(0);
    expect(failed).toEqual([]);
  });

  it('fails a store whose held refusal is a plain Error named DeliveryHeldError', async () => {
    const { failed } = await heldChecks(open(plainHeldRefusals));
    expect(failed).toEqual([WRITE_CHECK, DUPLICATE_CHECK]);
  });

  it.each([
    ['logs the event of a refused write', loggingRefusedWrite, [WRITE_CHECK, DUPLICATE_CHECK]],
    ['logs the event of a refused archive', loggingRefusedArchive, [WRITE_CHECK]],
    ['logs the event of a refused markEventSeen', loggingRefusedMark, [WRITE_CHECK]],
    ['holds an archive key within one tenant only', holdPerTenant, [WRITE_CHECK]],
    ['answers 0 for the id of the parked row', parkedIdZero, [WRITE_CHECK]],
  ] as const)('fails a store that %s', async (_name, wrap, expected) => {
    const { failed } = await heldChecks(open(wrap));
    expect(failed).toEqual(expected);
  });
});
