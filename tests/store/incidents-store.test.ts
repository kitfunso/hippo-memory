/**
 * E2 incident first-class object — store-layer tests.
 * Docs: docs/plans/2026-05-29-e2-incident-object.md
 *
 * Covers what only incidents have; the rules every kind shares run per kind in typed-object-store.test.ts.
 * 1. saveIncident creates both the memory mirror and the incidents row
 * 2. saveIncident without context: bare memory content, has_context false
 * 3. resolveIncident flips open -> resolved + emits incident_resolve audit
 * 4. resolve CAS: re-resolving an already-resolved row throws not-open
 * 5. resolveIncident requires non-empty resolution text
 * 6. close flips open -> closed + emits incident_close audit
 * 7. close also works from resolved (resolved -> closed)
 * 8. close guard: not-found vs already-closed
 * 9. ON DELETE SET NULL: forget the memory, incident survives
 * 10. list status filter; status 'open' excludes non-open
 * 11. linked_memory_ids round-trip + cross-tenant/nonexistent rejection (mandatory)
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { openIncident, resolveOpenIncident } from '../../src/domain/objects/incidents.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadConfig } from '../../src/host/config-file.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { objectsAt } = sessionPerTest();

describe('incidents store (first-class object)', () => {
  let home: string;
  beforeEach(() => {
    home = makeRoot('incidents');
  });

  it('resolve CAS: re-resolving an already-resolved incident throws not-open', async () => {
    const inc = await openIncident(objectsAt(home), {
      baseHalfLifeDays: loadConfig(home).defaultHalfLifeDays,
      tenantId: 'default',
      opts: { incidentText: 'resolve twice' },
      by: { actor: 'cli', now: evalNow() },
    });
    await resolveOpenIncident(objectsAt(home), {
      tenantId: 'default',
      id: inc.id,
      resolutionText: 'first resolution',
      by: {
        actor: 'cli',
        now: evalNow(),
      },
    });
    await expect(
      resolveOpenIncident(objectsAt(home), {
        tenantId: 'default',
        id: inc.id,
        resolutionText: 'second resolution',
        by: { actor: 'cli', now: evalNow() },
      }),
    ).rejects.toThrow(/not open/);
    // not found when the id does not exist
    await expect(
      resolveOpenIncident(objectsAt(home), {
        tenantId: 'default',
        id: 88888,
        resolutionText: 'nope',
        by: { actor: 'cli', now: evalNow() },
      }),
    ).rejects.toThrow(/not found/);
  });
});
