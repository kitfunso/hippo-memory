import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getHippoDbPath } from '../../src/db/index.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import { arr, forAll, pick } from '../_helpers/property.js';

describe('a readiness ping', () => {
  it('answers on a folder with no store without making one, and reads the store once a write has made it', async () => {
    await forAll(200, 6, arr(pick(['ping', 'write'] as const), 0, 4), async (steps) => {
      const root = makeRoot('ready', { init: false });
      const store = sqliteStore(root);
      let made = false;
      let kept = true;
      try {
        for (const step of ['ping' as const, ...steps]) {
          if (step === 'write') {
            await store.appendAuditEvents([{ tenantId: 'default', actor: 'cli', op: 'remember' }]);
            made = true;
          } else {
            await store.readiness.ping();
            kept = kept && existsSync(getHippoDbPath(root)) === made;
          }
        }
      } finally {
        await store.close();
      }
      expect(kept ? 'ready without making a store' : 'a ping made a store').toBe('ready without making a store');
    });
  });
});
