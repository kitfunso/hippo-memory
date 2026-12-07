import { describe, expect, it } from 'vitest';
import type { JsonValue } from '../../src/base/util/json.js';
import { closeHippoDb, openHippoDb, type DatabaseSyncLike } from '../../src/db/index.js';
import { appendAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { makeRoot } from '../_helpers/make-root.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';

const SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function withBigInts(text: string): Record<string, JsonValue> {
  return JSON.parse(text, (key, value) => (key.startsWith('b') ? BigInt(value) : value));
}

function auditOutcome(db: DatabaseSyncLike, ids: readonly string[], metadata: Record<string, JsonValue>, kept: string) {
  try {
    appendAuditEvents(
      db,
      ids.map((targetId) => ({ tenantId: 'default', actor: 'cli', op: 'remember' as const, targetId, metadata })),
    );
  } catch (err) {
    if (!(err instanceof TypeError) || !err.message.includes('BigInt')) throw err;
    return 'a bigint broke the audit write';
  }
  const stored = ids.map(
    (id) => db.prepare(`SELECT metadata_json FROM audit_log WHERE target_id = ?`).get(id)?.['metadata_json'],
  );
  return stored.every((json) => json === kept) ? 'stored with bigints as text' : 'stored metadata differs';
}

describe('audit metadata', () => {
  it('stores each bigint in audit metadata as its decimal text, in a write of one row or many', async () => {
    const db = openHippoDb(makeRoot('audit-bigint'));
    let run = 0;
    try {
      await forAll(124, 10, both(arr(both(pick([true, false]), int(0, 9)), 1, 3), int(1, 3)), ([values, rows]) => {
        const kept = values.map(([big, k], i) => (big ? `"b${i}":"${SAFE + BigInt(k)}"` : `"v${i}":${k}`));
        const ids = Array.from({ length: rows }, (_, j) => `big${run}e${j}`);
        run++;
        expect(auditOutcome(db, ids, withBigInts(`{${kept.join(',')}}`), `{${kept.join(',')}}`)).toBe(
          'stored with bigints as text',
        );
      });
    } finally {
      closeHippoDb(db);
    }
  });
});
