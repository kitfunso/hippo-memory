// The conformance suite hippo-memory/store-kit ships passes on hippo.db's store and on the smallest store.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HippoStore } from '../../src/base/ports/store-index.js';
import { runStoreConformance } from '../../src/entry/store-kit.js';
import { sqliteStore } from '../../src/store/sqlite/store.js';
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
