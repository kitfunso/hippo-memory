import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { closeHippoDb } from '../../src/db/index.js';
import { openHippoDb, openHippoDbReadOnly } from '../../src/db/open.js';
import { serveDashboard } from '../../src/surface/server/dashboard-listener.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { trySymlink } from '../_helpers/symlink.js';

const REMOTE_ID = 'github.com/acme/moved-global';

afterEach(() => {
  vi.unstubAllEnvs();
});

function legacyStore() {
  const project = join(makeRoot('dash-global-project', { init: false }), 'proj');
  mkdirSync(join(project, '.git'), { recursive: true });
  writeFileSync(join(project, '.git', 'config'), `[remote "origin"]\n\turl = https://${REMOTE_ID}\n`);
  const root = join(project, '.hippo');
  mkdirSync(join(root, 'episodic'), { recursive: true });
  const row = createMemory('a markdown row written before the store had a database');
  writeFileSync(join(root, 'episodic', `${row.id}.md`), serializeEntry(row));
  closeHippoDb(openHippoDb(root));
  return { root, id: row.id };
}

function savedOrigins(root: string): (string | null)[] {
  const db = openHippoDbReadOnly(root);
  try {
    const rows = db.prepare('SELECT origin_project FROM memories').all() as Array<{
      origin_project: string | null;
    }>;
    return rows.map((row) => row.origin_project);
  } finally {
    closeHippoDb(db);
  }
}

const ROUTES: readonly ((id: string) => string)[] = [
  () => '/api/overview',
  () => '/api/projects/global',
  () => '/api/projects/global/memories',
  (id) => `/api/memory/${id}`,
  () => '/api/search?q=markdown',
  () => '/api/cards',
  () => '/api/cards/card_missing',
];

it.for(ROUTES.map((route) => [route('<id>'), route] as const))(
  '%s names a legacy row by the global folder the dashboard started with, after HIPPO_HOME moves',
  async ([, route], { skip }) => {
    const started = makeRoot('dash-global-started');
    const moved = makeRoot('dash-global-moved', { config: { projectIdentity: { remote: false } } });
    const link = join(makeRoot('dash-global-link', { init: false }), 'home');
    if (!trySymlink(started, link, 'junction')) return skip('this machine cannot make a folder link');
    vi.stubEnv('HIPPO_HOME', link);
    const { root, id } = legacyStore();
    const dash = await serveDashboard({
      hippoRoot: root,
      port: 0,
      token: 'test-dashboard-token-0123456789',
      tenantId: 'default',
    });
    try {
      unlinkSync(link);
      expect(trySymlink(moved, link, 'junction')).toBe(true);
      const url = new URL(route(id), `http://127.0.0.1:${dash.port}`);
      url.searchParams.set('token', dash.ticket());
      await (await fetch(url)).arrayBuffer();
    } finally {
      await dash.stop();
    }
    expect(savedOrigins(root)).toEqual([REMOTE_ID]);
  },
);
