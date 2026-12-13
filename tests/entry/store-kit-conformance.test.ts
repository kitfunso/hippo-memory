// The conformance suite hippo-memory/store-kit ships passes on hippo.db's store and on the smallest store.
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { ConnectorEvent } from '../../src/base/ports/store.js';
import type { HippoStore } from '../../src/base/ports/store-index.js';
import {
  DeliveryHeldError,
  OPTIONAL_GROUPS,
  runStoreConformance,
  type OptionalGroup,
  type StoreGroups,
} from '../../src/entry/store-kit.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runPackagedConformance } from '../_helpers/store-conformance.js';

runPackagedConformance();

it('OPTIONAL_GROUPS lists each optional group once', () => {
  expectTypeOf<(typeof OPTIONAL_GROUPS)[number]>().toEqualTypeOf<OptionalGroup>();
  expect(new Set(OPTIONAL_GROUPS).size).toBe(OPTIONAL_GROUPS.length);
});

it('takes a consolidation group without mergeSearchIndex, as an adapter written before it was added', () => {
  expectTypeOf<Omit<StoreGroups['consolidation'], 'mergeSearchIndex'>>().toMatchTypeOf<StoreGroups['consolidation']>();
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
