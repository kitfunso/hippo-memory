// The dashboard acts as an admin with no owner, so no answer of it holds a personal row.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  get,
  makeStore,
  seed,
  startDashboard,
  type RunningDashboard,
  type TmpStore,
} from '../_helpers/dashboard-fixture.js';
import { replaceDetectedConflicts } from '../_helpers/root-forms.js';

let store: TmpStore;
let dash: RunningDashboard;
let open = '';
let team = '';
let personal = '';

beforeAll(async () => {
  store = makeStore('dash-personal');
  const root = store.hippoRoot;
  open = seed(root, 'salary band review is in March').id;
  team = seed(root, 'legal salary audit is in April', { scope: 'private:legal' }).id;
  personal = seed(root, 'my own salary talk is on 5 Jan', { scope: 'personal:private:bob', tags: ['payrise'] }).id;
  replaceDetectedConflicts(root, [{ memoryAId: open, memoryBId: personal, reason: 'dates', score: 0.9 }]);
  dash = await startDashboard(root);
});
afterAll(async () => {
  await dash?.close();
  store?.cleanup();
});

async function body<T>(path: string): Promise<T> {
  const reply = await get(dash.port, path);
  expect(reply.status).toBe(200);
  // SAFETY: each caller names the shape its route answers with a 200.
  return JSON.parse(reply.body) as T;
}

const ids = (rows: readonly { id: string }[]) => rows.map((r) => r.id).sort();

describe('a personal row on the dashboard', () => {
  it('is in no list, point set or lesson, and in no count', async () => {
    const shown = [open, team].sort();
    const list = await body<{
      total: number;
      counts: { conflict: number };
      rows: { id: string; inConflict: boolean }[];
    }>('/api/projects/p:alpha/memories');
    expect([ids(list.rows), list.total, list.counts.conflict]).toEqual([shown, 2, 0]);
    expect(list.rows.map((r) => r.inConflict)).toEqual([false, false]);

    const project = await body<{ summary: { live: number; openConflicts: number }; scatter: { ids: string[] } }>(
      '/api/projects/p:alpha',
    );
    expect([project.summary.live, project.summary.openConflicts, project.scatter.ids.sort()]).toEqual([2, 0, shown]);

    const overview = await body<{ total: number; projects: { live: number; openConflicts: number }[] }>(
      '/api/overview',
    );
    expect([overview.total, overview.projects[0].live, overview.projects[0].openConflicts]).toEqual([2, 2, 0]);

    const lessons = await body<{ total: number; rows: { id: string }[] }>('/api/lessons?days=30');
    expect([ids(lessons.rows), lessons.total]).toEqual([shown, 2]);
  });

  it.each([
    ['salary', 2],
    ['payrise', 0],
  ])('is no search hit for %s', async (text, total) => {
    expect((await body<{ total: number }>(`/api/search?q=${text}`)).total).toBe(total);
  });

  it('has no drawer, and is not the other side in the drawer of its pair', async () => {
    expect((await get(dash.port, `/api/memory/${personal}`)).status).toBe(404);
    expect((await body<{ conflicts: unknown[] }>(`/api/memory/${open}`)).conflicts).toEqual([]);
    expect((await get(dash.port, `/api/memory/${team}`)).status).toBe(200);
  });

  it('leaves a store of only personal rows reading as empty', async () => {
    const own = makeStore('dash-personal-only');
    seed(own.hippoRoot, 'a note of my own', { scope: 'personal:private:bob' });
    const only = await startDashboard(own.hippoRoot);
    try {
      const reply = await get(only.port, '/api/lessons?days=30');
      expect(JSON.parse(reply.body)).toMatchObject({ storeEmpty: true, total: 0 });
    } finally {
      await only.close();
      own.cleanup();
    }
  });
});
