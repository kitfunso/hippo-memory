// Pins the status and JSON body of every dashboard read and write the SPA makes, on a fixed store and clock, so a
// change to how the dashboard is served moves no byte. Snapshot ids, card ids and card timestamps are masked.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Layer } from '../../src/base/memory/entry.js';
import { quarantineScopeFor } from '../../src/domain/trust/quarantine.js';
import { createCard, replaceDetectedConflicts } from '../_helpers/root-forms.js';
import {
  embed,
  get,
  isoAgo,
  makeStore,
  postJson,
  seed,
  startDashboard,
  type Json,
  type Reply,
  type RunningDashboard,
  type TmpStore,
} from '../_helpers/dashboard-fixture.js';

const AT_RISK = { halfLifeDays: 10, created: isoAgo(0), lastRetrieved: isoAgo(0) } as const;
const FADING = { halfLifeDays: 100, created: isoAgo(150), lastRetrieved: isoAgo(150) } as const;

let store: TmpStore;
let dash: RunningDashboard;

beforeAll(async () => {
  store = makeStore('hippo-dash-golden');
  const root = store.hippoRoot;
  seed(root, 'zeta strong fact', { id: 'mem_g_strong', tags: ['ops'] });
  seed(root, 'risk of loss', { id: 'mem_g_risk', ...AT_RISK });
  seed(root, 'mid fading', { id: 'mem_g_fading', ...FADING });
  seed(root, 'pinned fact', { id: 'mem_g_pinned', ...AT_RISK, pinned: true });
  seed(root, 'semantic fact', { id: 'mem_g_semantic', layer: Layer.Semantic });
  seed(root, 'buffer fact', { id: 'mem_g_buffer', layer: Layer.Buffer });
  seed(root, `long ${'x'.repeat(295)}`, { id: 'mem_g_long' });
  seed(root, 'deploy target is fly', { id: 'mem_g_fly' });
  seed(root, 'deploy target is render', { id: 'mem_g_render' });
  seed(root, 'a raw receipt', { id: 'mem_g_raw', kind: 'raw' });
  seed(root, 'beta only', { id: 'mem_g_beta', originProject: 'beta', retrievalCount: 1 });
  seed(root, 'global note', { id: 'mem_g_global', originProject: '' });
  seed(root, 'unassigned note', { id: 'mem_g_unassigned', originProject: null });
  seed(root, 'replaced', { id: 'mem_g_superseded', kind: 'superseded', supersededBy: 'mem_g_strong' });
  seed(root, 'archived row', { id: 'mem_g_archived', kind: 'archived' });
  seed(root, 'pending review', { id: 'mem_g_quarantined', scope: quarantineScopeFor(null) });
  seed(root, 'another tenant', { id: 'mem_g_tenant_b', tenantId: 'tenant_b' });
  embed(root, ['mem_g_strong', 'mem_g_fly']);
  replaceDetectedConflicts(root, [
    { memoryAId: 'mem_g_fly', memoryBId: 'mem_g_render', reason: 'deploy target', score: 0.9 },
  ]);
  const parent = await createCard(root, 'default', { title: 'parent', repo: 'r', contract: 'c', budget: 3 });
  await createCard(root, 'default', { title: 'child', dependsOn: [parent.id] });
  dash = await startDashboard(root);
});

afterAll(async () => {
  await dash.close();
  store.cleanup();
});

/** Masks what the store or the wall clock picks: snapshot ids, card ids in first-seen order, and ISO timestamps on the
 * card routes only, since every memory timestamp comes from the fixed clock. */
function masker(): (path: string, text: string) => string {
  const cards = new Map<string, string>();
  return (path, text) => {
    const masked = text.replace(/"snapshotId":\d+/g, '"snapshotId":"<id>"');
    if (!path.startsWith('/api/cards')) return masked;
    return masked
      .replace(/card_[A-Za-z0-9]+/g, (id) => {
        if (!cards.has(id)) cards.set(id, `card_#${cards.size + 1}`);
        return cards.get(id)!;
      })
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '<ts>');
  };
}

const ALPHA = `/api/projects/${encodeURIComponent('p:alpha')}`;

const READS = [
  '/api/overview',
  ALPHA,
  `/api/projects/${encodeURIComponent('p:beta')}`,
  '/api/projects/global',
  '/api/projects/unassigned',
  `${ALPHA}/memories`,
  `${ALPHA}/memories?sort=content&dir=asc`,
  `${ALPHA}/memories?sort=retrievals`,
  `${ALPHA}/memories?chip=risk`,
  `${ALPHA}/memories?chip=pinned`,
  `${ALPHA}/memories?chip=conflict`,
  `${ALPHA}/memories?layers=semantic,buffer`,
  `${ALPHA}/memories?q=fact`,
  `${ALPHA}/memories?smax=0.5&amin=1`,
  `${ALPHA}/memories?limit=2&offset=1`,
  '/api/memory/mem_g_fly',
  '/api/memory/mem_g_long',
  '/api/memory/mem_g_pinned',
  '/api/search?q=fact',
  '/api/search?q=bet',
  '/api/search?q=deploy',
  '/api/lessons',
  '/api/lessons?days=30&origins=rule,mistake,written,teammate,auto&limit=3',
  '/api/lessons?days=8',
  '/api/cards',
  '/api/review',
  `/api/projects/${encodeURIComponent('p:nope')}`,
  '/api/memory/mem_g_tenant_b',
  '/api/memory/mem_g_superseded',
  `${ALPHA}/memories?limit=0`,
  '/api/search?q=a',
  '/api/memory/a.b',
  '/api/nope',
] as const;

const WRITES: ReadonlyArray<readonly [string, Json]> = [
  ['/api/memory/mem_g_risk/pin', { pinned: true }],
  ['/api/memory/mem_g_risk/pin', { pinned: false }],
  ['/api/memory/mem_g_semantic/wrong', {}],
  ['/api/conflicts/1/resolve', { keep: 'mem_g_fly' }],
  ['/api/conflicts/1/resolve', { keep: 'mem_g_fly' }],
  ['/api/memory/mem_g_buffer/forget', {}],
  ['/api/memory/mem_g_raw/forget', {}],
  ['/api/memory/mem_g_tenant_b/pin', { pinned: true }],
  ['/api/memory/mem_g_strong/pin', {}],
  ['/api/review/mem_g_fly/approve', {}],
  ['/api/review/mem_g_fly/reject', {}],
  ['/api/review/mem_g_fly/edit', { content: 'a new text' }],
  ['/api/review/mem_g_fly/merge', { content: 'a new text', into: 'mem_g_strong' }],
];

const mask = masker();

/** The status and the parsed body, so a failure diffs the field that changed; a body that is not JSON stays text. */
interface Pinned {
  status: number;
  body: Json | string;
}

function pinned(path: string, reply: Reply): Pinned {
  const text = mask(path, reply.body);
  try {
    return { status: reply.status, body: JSON.parse(text) };
  } catch {
    return { status: reply.status, body: text };
  }
}

const COMMENTS: ReadonlyArray<readonly [string, string, Json]> = [
  ['a comment', 'first', { body: ' first note ' }],
  ['an empty comment', 'first', { body: '  ' }],
  ['a comment over 10000 units', 'first', { body: 'x'.repeat(10_001) }],
  ['a comment that is no text', 'first', { body: 5 }],
  ['a comment of only control characters', 'first', { body: '\u202E\u0007' }],
  ['a comment of only a C1 control character', 'first', { body: '\u009B' }],
  ['a comment on an unknown card', 'card_nope', { body: 'hi' }],
];

// The reads run first, then the writes in order: each write changes what the later reads see.
describe('dashboard JSON bodies', () => {
  it.each(READS)('GET %s', async (path) => {
    expect(pinned(path, await get(dash.port, path))).toMatchSnapshot();
  });

  it('GET the first card by id', async () => {
    const cardId = /"id":"(card_[A-Za-z0-9]+)"/.exec((await get(dash.port, '/api/cards')).body)?.[1];
    const path = `/api/cards/${cardId}`;
    expect(pinned(path, await get(dash.port, path))).toMatchSnapshot();
  });

  // After 32 replies the server checkpoints in the background, which would make a write report old text.
  it('restarts the server, so no background checkpoint runs during the writes', async () => {
    await dash.close();
    dash = await startDashboard(store.hippoRoot);
  });

  it.each(WRITES)('POST %s %j', async (path, body) => {
    expect(pinned(path, await postJson(dash.port, path, body))).toMatchSnapshot();
  });

  it('GET /api/overview after the writes', async () => {
    expect(pinned('/api/overview', await get(dash.port, '/api/overview'))).toMatchSnapshot();
  });

  it.each(COMMENTS)('POST %s', async (_name, card, payload) => {
    const first = /"id":"(card_[A-Za-z0-9]+)"/.exec((await get(dash.port, '/api/cards')).body)?.[1];
    const path = `/api/cards/${card === 'first' ? first : card}/comments`;
    expect(pinned(path, await postJson(dash.port, path, payload))).toMatchSnapshot();
  });

  it('GET /api/cards after a comment', async () => {
    expect(pinned('/api/cards', await get(dash.port, '/api/cards'))).toMatchSnapshot();
  });
});
