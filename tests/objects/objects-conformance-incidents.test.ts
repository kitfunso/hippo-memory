// The incident kind answers: open, resolve, close and links.
import { describe, expect, it } from 'vitest';
import { TENANT_B } from '../_helpers/store-conformance.js';
import {
  T5,
  conforms,
  ids,
  mirrorViews,
  added,
  opening,
  mirrorIdOf,
  openIncident,
  incidentOf,
  opened,
  seededIncidents,
  SEED_CALLS,
  SEED_AUDIT_ROWS,
  useObjectsConformance,
} from '../_helpers/objects-conformance.js';

useObjectsConformance();

describe('Objects, the incident kind', () => {
  it('refuses an open that links an id that is no memory of the tenant, naming the first one in the order given, and keeps no mirror, row, audit row or id', async () => {
    const { openings, calls } = seededIncidents();
    const [ours, , , foreign] = openings.map(mirrorIdOf);
    const refused = [
      opening(7, { at: T5, links: ['mem_never_written'] }),
      opening(8, { at: T5, links: [ours, foreign] }),
      opening(9, { at: T5, links: ['mem_gone_b', foreign, 'mem_gone_a'] }),
      opening(10, { at: T5, tenantId: TENANT_B, links: [foreign, ours] }),
    ];
    const next = opening(11, { at: T5, links: [ours] });
    const side = await conforms([
      ...calls,
      ...refused.map(openIncident),
      mirrorViews(refused.map(mirrorIdOf)),
      ids('incident', { limit: 10 }),
      ids('incident', { limit: 10 }, TENANT_B),
      openIncident(next),
    ]);
    expect(side.outcomes.slice(SEED_CALLS)).toEqual([
      { value: { refused: 'unlinked', memoryId: 'mem_never_written' } },
      { value: { refused: 'unlinked', memoryId: foreign } },
      { value: { refused: 'unlinked', memoryId: 'mem_gone_b' } },
      { value: { refused: 'unlinked', memoryId: ours } },
      { value: [] },
      { value: [6, 5, 3, 2, 1] },
      { value: [4] },
      { value: incidentOf(7, next) },
    ]);
    expect(added(side).slice(SEED_AUDIT_ROWS)).toEqual(opened(14, 7, next));
  });
});
