// The incident kind answers: open, resolve, close and links.
import { describe, expect, it } from 'vitest';
import { TENANT_B } from '../_helpers/store-conformance.js';
import {
  T4,
  T5,
  conforms,
  byId,
  ids,
  mirrorViews,
  added,
  auditRow,
  opening,
  linkedTo,
  mirrorIdOf,
  openIncident,
  resolve,
  incidentOf,
  incidentMirror,
  opened,
  DRAINED,
  seededIncidents,
  SEED_CALLS,
  SEED_AUDIT_ROWS,
  useObjectsConformance,
} from '../_helpers/objects-conformance.js';

useObjectsConformance();

describe('Objects, the incident kind', () => {
  it('holds the linked ids as given: memories of the tenant, one cited twice, and the mirror the same open writes; an empty context counts as none', async () => {
    const { openings, calls } = seededIncidents();
    const bare = opening(7, { at: T5, context: '' });
    const cited = opening(8, {
      at: T5,
      context: 'after 1',
      links: [mirrorIdOf(openings[0]), mirrorIdOf(bare), mirrorIdOf(openings[0])],
    });
    const own = opening(9, { at: T5 });
    const selfCited = linkedTo(own, [mirrorIdOf(own)]);
    const theirs = opening(10, { at: T5, tenantId: TENANT_B, links: [mirrorIdOf(openings[3])] });
    const side = await conforms([
      ...calls,
      openIncident(bare),
      openIncident(cited),
      openIncident(selfCited),
      openIncident(theirs),
      byId('incident', 8),
      byId('incident', 10),
      byId('incident', 10, TENANT_B),
      mirrorViews([bare, cited, selfCited, theirs].map(mirrorIdOf)),
    ]);
    expect(side.outcomes.slice(SEED_CALLS)).toEqual([
      { value: incidentOf(7, bare) },
      { value: incidentOf(8, cited) },
      { value: incidentOf(9, selfCited) },
      { value: incidentOf(10, theirs) },
      { value: incidentOf(8, cited) },
      { value: null },
      { value: incidentOf(10, theirs) },
      { value: [theirs, bare, cited, selfCited].map(incidentMirror) },
    ]);
    expect(added(side).slice(SEED_AUDIT_ROWS)).toEqual([
      ...opened(14, 7, bare),
      ...opened(16, 8, cited),
      ...opened(18, 9, selfCited),
      ...opened(20, 10, theirs),
    ]);
    expect(added(side)[14].metadata).toEqual({ incident_id: 7, has_context: false, linked_memory_count: 0 });
    expect(added(side)[16].metadata).toEqual({ incident_id: 8, has_context: true, linked_memory_count: 3 });
  });

  it('resolve moves an open row to resolved once with one resolve row; a resolved, a closed, a missing and a foreign row are refused and stay as they were', async () => {
    const { openings, calls } = seededIncidents();
    const side = await conforms([
      ...calls,
      resolve(3, T5, 'restarted the pool'),
      resolve(3, T5, 'again'),
      resolve(2, T5, 'again'),
      resolve(1, T5, 'again'),
      resolve(9, T5, 'none'),
      resolve(4, T5, 'not ours'),
      byId('incident', 3),
      byId('incident', 2),
      byId('incident', 1),
      byId('incident', 4, TENANT_B),
      ids('incident', { status: 'resolved', limit: 10 }),
    ]);
    const restarted = incidentOf(3, openings[2], {
      status: 'resolved',
      resolutionText: 'restarted the pool',
      resolvedAt: T5,
    });
    expect(side.outcomes.slice(SEED_CALLS)).toEqual([
      { value: restarted },
      { value: { refused: 'status', status: 'resolved' } },
      { value: { refused: 'status', status: 'resolved' } },
      { value: { refused: 'status', status: 'closed' } },
      { value: { refused: 'missing' } },
      { value: { refused: 'missing' } },
      { value: restarted },
      { value: incidentOf(2, openings[1], DRAINED) },
      { value: incidentOf(1, openings[0], { status: 'closed', closedAt: T4 }) },
      { value: incidentOf(4, openings[3]) },
      { value: [3, 2] },
    ]);
    expect(added(side).slice(SEED_AUDIT_ROWS)).toEqual([auditRow(14, T5, 'incident_resolve', '3', { incident_id: 3 })]);
  });
});
