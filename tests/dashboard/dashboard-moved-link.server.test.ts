import { afterEach, expect, it, vi } from 'vitest';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { serveDashboard } from '../../src/surface/server/dashboard-listener.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { trySymlink } from '../_helpers/symlink.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('the dashboard reads the store it started on after the link it started through points at another store', async ({
  skip,
}) => {
  const started = makeRoot('dash-moved-started');
  const other = makeRoot('dash-moved-other');
  for (const n of [1, 2]) writeEntry(started, createMemory(`the started store row ${n}`));
  const link = join(makeRoot('dash-moved-link', { init: false }), 'store');
  if (!trySymlink(started, link, 'junction')) return skip('this machine cannot make a folder link');
  vi.stubEnv('HIPPO_HOME', makeRoot('dash-moved-home'));
  const dash = await serveDashboard({
    hippoRoot: link,
    port: 0,
    token: 'test-dashboard-token-0123456789',
    tenantId: 'default',
  });
  try {
    unlinkSync(link);
    expect(trySymlink(other, link, 'junction')).toBe(true);
    const res = await fetch(`http://127.0.0.1:${dash.port}/api/overview?token=${dash.ticket()}`);
    expect(res.status).toBe(200);
    const overview: unknown = await res.json();
    expect(overview).toMatchObject({ total: 2 });
  } finally {
    await dash.stop();
  }
});
