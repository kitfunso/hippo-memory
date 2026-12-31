// An incident shows the memories it links to, so opening one never links a memory that the caller cannot read, and
// the refusal does not tell a hidden memory from one that is not there.
import { describe, expect, it } from 'vitest';
import type { Actor } from '../../src/api/index.js';
import { incidentOpen } from '../../src/api/objects/object-kinds.js';
import { quarantineScopeFor } from '../../src/base/scope/recall-scope.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { arr, both, forAll, pick } from '../_helpers/property.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { apiCtx, writeEntry, sessionDb } = sessionPerTest();
const GRANTED = 'slack:private:C1';
const OTHER = 'slack:private:C2';

const ada: Actor = { subject: 'api_key:k1', role: 'member', owner: 'ada', scopes: [GRANTED] };
const viewer: Actor = { subject: 'api_key:k2', role: 'viewer', owner: 'bea', scopes: [] };

interface Row {
  readonly scope: string | null;
  readonly tenantId?: string;
  readonly readers: readonly Actor[];
}

/** Each memory of the store and who may read it. */
const ROWS: ReadonlyMap<string, Row> = new Map([
  ['m_open', { scope: null, readers: [ada, viewer] }],
  ['m_public', { scope: 'slack:public:C3', readers: [ada, viewer] }],
  ['m_granted', { scope: GRANTED, readers: [ada] }],
  ['m_other', { scope: OTHER, readers: [] }],
  ['m_held', { scope: quarantineScopeFor(null), readers: [] }],
  ['m_personal', { scope: 'personal:private:cy', readers: [] }],
  ['m_tenant', { scope: null, tenantId: 'birch', readers: [] }],
]);
const GONE = 'm_none';

describe('the memories an incident links to', () => {
  it('are all readable by the caller, else nothing is stored', async () => {
    const root = makeRoot('incident-links', { config: { sharedStore: true, embeddings: { enabled: false } } });
    for (const [id, { scope, tenantId }] of ROWS) {
      writeEntry(root, { ...createMemory(`the cedar rack ${id}`, { tenantId }), id, scope });
    }
    const opened = (): number => Number(sessionDb(root).prepare('SELECT COUNT(*) AS n FROM incidents').get()!.n);
    let refused = 0;
    let kept = 0;
    const links = arr(
      (rng) => (rng() < 0.6 ? pick(['m_open', 'm_public', 'm_granted'])(rng) : pick([...ROWS.keys(), GONE])(rng)),
      0,
      5,
    );
    await forAll(20261230, 200, both(pick([ada, viewer]), links), async ([actor, linkedMemoryIds]) => {
      const before = opened();
      const hidden = linkedMemoryIds.find((id) => !ROWS.get(id)?.readers.includes(actor));
      const write = incidentOpen(apiCtx(root, 'default', actor), {
        incidentText: 'the cedar pump stopped',
        linkedMemoryIds,
      });
      if (hidden === undefined) {
        await write;
        kept++;
        return expect(opened()).toBe(before + 1);
      }
      await expect(write).rejects.toThrow(`linked memory ${hidden} not found for tenant default`);
      refused++;
      expect(opened()).toBe(before);
    });
    expect(Math.min(refused, kept)).toBeGreaterThan(30);
  });
});
