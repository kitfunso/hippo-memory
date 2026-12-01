import { afterEach, expect, it, vi } from 'vitest';
import { serveDashboard } from '../../src/surface/server/dashboard-listener.js';
import { globalLink, legacyStore, savedOrigins } from '../_helpers/moved-global.js';

const REMOTE_ID = 'github.com/acme/moved-global';

afterEach(() => {
  vi.unstubAllEnvs();
});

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
    const home = globalLink('dash-global');
    if (home === null) return skip('this machine cannot make a folder link');
    vi.stubEnv('HIPPO_HOME', home.link);
    const { root, id } = legacyStore('dash-global-project', REMOTE_ID);
    const dash = await serveDashboard({
      hippoRoot: root,
      port: 0,
      token: 'test-dashboard-token-0123456789',
      tenantId: 'default',
    });
    try {
      home.move();
      const url = new URL(route(id), `http://127.0.0.1:${dash.port}`);
      url.searchParams.set('token', dash.ticket());
      await (await fetch(url)).arrayBuffer();
    } finally {
      await dash.stop();
    }
    expect(savedOrigins(root)).toEqual([REMOTE_ID]);
  },
);
