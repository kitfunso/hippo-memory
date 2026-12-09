import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { listRecallEntries } from '../../src/store/sqlite/recall/search-rows.js';
import { seedRows } from '../_helpers/fts-recall.js';
import { makeRoot } from '../_helpers/make-root.js';
import { forAll, int } from '../_helpers/property.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('recall on a broken full-text index', () => {
  it('finds rows by LIKE and warns at least once in every hundred failed searches, however many run', async () => {
    vi.stubEnv('HIPPO_LOG', 'warn');
    vi.stubEnv('HIPPO_LOG_FORMAT', undefined);
    const db = openHippoDb(makeRoot('fts-broken'));
    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    const warnings = (): number => lines.filter((line) => line.startsWith('[hippo] warn: FTS search failed')).length;
    try {
      seedRows(db, [{ content: 'the deploy key sits in the vault' }]);
      db.exec('DROP TABLE memories_fts');
      await forAll(160, 3, int(200, 240), (searches) => {
        const before = warnings();
        let found = 0;
        for (let i = 0; i < searches; i++) {
          found += listRecallEntries(db, 'deploy vault', { tenantId: 'default' }).length;
        }
        const kept = found === searches && warnings() - before >= Math.floor(searches / 100);
        expect(kept ? 'kept warning' : 'went quiet').toBe('kept warning');
      });
    } finally {
      closeHippoDb(db);
    }
  });
});
