// Regression bar: every
// /v1 and /mcp route must 401 without a valid Bearer. The route list is derived from
// the route table so a new route missing buildContextWithAuth/requireAuth fails here.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ServerHandle } from '../../src/server.js';
import { serve } from '../_helpers/store-switch.js';
import { HOST_ROUTES, routeLabel } from '../../src/surface/server/route-table.js';
import { V1_ROWS } from '../_helpers/v1-route-rows.js';
import { makeRoot } from '../_helpers/make-root.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

// The /v1 rows come from the live table; the routes outside it come from HOST_ROUTES, which boot.ts dispatches.
const INLINE_ROUTES: readonly string[] = Object.values(HOST_ROUTES).map(({ method, path }) => `${method} ${path}`);

// Rows the old source-text parse found in the table.
const OLD_PARSED_V1_COUNT = 62;

// The rows that skip the key check because their own signature check is the proof.
const PUBLIC = V1_ROWS.filter(({ route }) => route.auth === 'webhook-signature').map(({ key }) => key);

const derivedRoutes = (): Set<string> => new Set([...V1_ROWS.map((row) => row.key), ...INLINE_ROUTES]);

// Every authed route with a request shape that clears pre-auth validation, so a
// 401 (not 400) proves the Bearer check ran. :param segments become '1'.
const AUTHED_ROUTES: ReadonlyArray<{
  method: string;
  pattern: string;
  query?: string;
  body?: string;
}> = [
  { method: 'POST', pattern: '/v1/memories', body: '{"content":"x"}' },
  { method: 'GET', pattern: '/v1/graph' },
  { method: 'GET', pattern: '/v1/memories', query: '?q=test' },
  { method: 'GET', pattern: '/v1/sessions/:id/assemble' },
  { method: 'GET', pattern: '/v1/recall/drill/:id' },
  { method: 'POST', pattern: '/v1/memories/:id/archive', body: '{"reason":"x"}' },
  { method: 'POST', pattern: '/v1/memories/:id/supersede', body: '{"content":"y"}' },
  { method: 'POST', pattern: '/v1/memories/:id/promote' },
  { method: 'DELETE', pattern: '/v1/memories/:id' },
  { method: 'POST', pattern: '/v1/outcome', body: '{"good":true}' },
  { method: 'GET', pattern: '/v1/context' },
  { method: 'POST', pattern: '/v1/context/prompt', body: '{"cwd":"x"}' },
  {
    method: 'POST',
    pattern: '/v1/vectors/nearest',
    body: '{"vector":[1,0],"spec":{"tenantId":"default","includeSuperseded":false}}',
  },
  { method: 'POST', pattern: '/v1/sleep' },
  { method: 'POST', pattern: '/v1/auth/keys', body: '{"label":"x"}' },
  { method: 'GET', pattern: '/v1/auth/keys' },
  { method: 'DELETE', pattern: '/v1/auth/keys/:keyId' },
  { method: 'POST', pattern: '/v1/auth/keys/:keyId/grants', body: '{"scope":"slack:private:c1"}' },
  { method: 'DELETE', pattern: '/v1/auth/keys/:keyId/grants', query: '?scope=slack:private:c1' },
  { method: 'GET', pattern: '/v1/audit' },
  { method: 'POST', pattern: '/v1/predictions', body: '{"claim":"x","classTag":"y"}' },
  { method: 'GET', pattern: '/v1/predictions' },
  { method: 'GET', pattern: '/v1/predictions/stats', query: '?class=x' },
  { method: 'GET', pattern: '/v1/predictions/:id' },
  { method: 'POST', pattern: '/v1/predictions/:id/close', body: '{"state":"closed"}' },
  { method: 'POST', pattern: '/v1/decisions', body: '{"text":"x"}' },
  { method: 'GET', pattern: '/v1/decisions' },
  { method: 'POST', pattern: '/v1/decisions/:id/supersede', body: '{"text":"x"}' },
  { method: 'POST', pattern: '/v1/decisions/:id/close' },
  { method: 'GET', pattern: '/v1/decisions/:id' },
  { method: 'POST', pattern: '/v1/incidents', body: '{"text":"x"}' },
  { method: 'GET', pattern: '/v1/incidents' },
  { method: 'POST', pattern: '/v1/incidents/:id/resolve', body: '{"resolutionText":"x"}' },
  { method: 'POST', pattern: '/v1/incidents/:id/close' },
  { method: 'GET', pattern: '/v1/incidents/:id' },
  { method: 'POST', pattern: '/v1/processes', body: '{"processName":"x"}' },
  { method: 'GET', pattern: '/v1/processes' },
  { method: 'POST', pattern: '/v1/processes/:id/supersede', body: '{"steps":["x"]}' },
  { method: 'POST', pattern: '/v1/processes/:id/close' },
  { method: 'GET', pattern: '/v1/processes/:id' },
  { method: 'POST', pattern: '/v1/policies', body: '{"policyName":"x","policyText":"y"}' },
  { method: 'GET', pattern: '/v1/policies' },
  { method: 'GET', pattern: '/v1/policies/asof', query: '?date=2026-01-01' },
  { method: 'POST', pattern: '/v1/policies/:id/supersede', body: '{"policyText":"x"}' },
  { method: 'POST', pattern: '/v1/policies/:id/close' },
  { method: 'GET', pattern: '/v1/policies/:id' },
  { method: 'POST', pattern: '/v1/skills', body: '{"skillName":"x","instructions":"y"}' },
  { method: 'GET', pattern: '/v1/skills' },
  { method: 'GET', pattern: '/v1/skills/export' },
  { method: 'POST', pattern: '/v1/skills/:id/supersede', body: '{"instructions":"x"}' },
  { method: 'POST', pattern: '/v1/skills/:id/close' },
  { method: 'GET', pattern: '/v1/skills/:id' },
  { method: 'POST', pattern: '/v1/project-briefs', body: '{"repo":"x","summary":"y"}' },
  { method: 'GET', pattern: '/v1/project-briefs' },
  { method: 'POST', pattern: '/v1/project-briefs/refresh', body: '{"repo":"x"}' },
  { method: 'POST', pattern: '/v1/project-briefs/:id/supersede', body: '{"summary":"x"}' },
  { method: 'POST', pattern: '/v1/project-briefs/:id/close' },
  { method: 'GET', pattern: '/v1/project-briefs/:id' },
  { method: 'POST', pattern: '/v1/customer-notes', body: '{"customer":"x","note":"y"}' },
  { method: 'GET', pattern: '/v1/customer-notes' },
  { method: 'POST', pattern: '/v1/customer-notes/:id/supersede', body: '{"note":"x"}' },
  { method: 'POST', pattern: '/v1/customer-notes/:id/close' },
  { method: 'GET', pattern: '/v1/customer-notes/:id' },
  { method: 'GET', pattern: '/v1/quarantine' },
  { method: 'POST', pattern: '/v1/quarantine/:id/approve' },
  { method: 'POST', pattern: '/v1/quarantine/:id/reject' },
  { method: 'POST', pattern: '/v1/quarantine/:id/edit', body: '{"content":"deploy the eu cluster on tuesday"}' },
  { method: 'POST', pattern: '/mcp', body: '{"jsonrpc":"2.0","method":"tools/list","id":1}' },
  { method: 'GET', pattern: '/mcp/stream' },
];

// Every method a client can send; an undeclared pair answering anything but 404 is a route outside the table.
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
// Paths no row declares, so a route added outside the table on a new path shows too.
const UNDECLARED_PATHS = [
  '/',
  '/v1',
  '/v1/unknown',
  '/v2/memories',
  '/admin',
  '/debug',
  '/metrics',
  '/healthz',
  '/mcp/x',
];

function requestInit(method: string): RequestInit {
  return method === 'GET' || method === 'HEAD'
    ? { method }
    : { method, headers: { 'content-type': 'application/json' }, body: '{}' };
}

function requestPath(pattern: string, query?: string): string {
  const path = pattern.replace(/:\w+/g, '1');
  return query ? `${path}${query}` : path;
}

describe('server Bearer lockdown', () => {
  let root: string;
  let handle: ServerHandle;

  beforeEach(async () => {
    root = makeRoot('lockdown');
    // '0' disables the default limiter (20 rps/burst 40), which would
    // 429 the ~120 /v1 requests this file sends.
    vi.stubEnv('HIPPO_V1_RPS', '0');
    handle = await serve({ hippoRoot: root, host: '127.0.0.1', port: 0 });
  });

  afterEach(async () => {
    await handle.stop();
  });

  it('every non-public row of the live route table answers 401 to a request with no credential', async () => {
    const open: string[] = [];
    for (const { route } of V1_ROWS) {
      if (route.auth === 'webhook-signature') continue;
      const method = route.method;
      const path = requestPath(routeLabel(route));
      const init: RequestInit = { method, headers: { 'content-type': 'application/json' } };
      if (method !== 'GET') init.body = '{}';
      const res = await fetch(`http://127.0.0.1:${handle.port}${path}`, init);
      if (res.status !== 401) open.push(`${method} ${path} -> ${res.status}`);
    }
    expect(open).toEqual([]);
  });

  it('every method on every path answers 404 unless the route table or HOST_ROUTES declares the pair', async () => {
    const declared = new Set(
      [...derivedRoutes()].map((key) => {
        const [method, pattern] = key.split(' ');
        return `${method} ${requestPath(pattern)}`;
      }),
    );
    const paths = new Set([...declared].map((key) => key.split(' ')[1]));
    for (const path of UNDECLARED_PATHS) paths.add(path);
    const answered: string[] = [];
    for (const path of paths) {
      for (const method of METHODS) {
        if (declared.has(`${method} ${path}`)) continue;
        const res = await fetch(`http://127.0.0.1:${handle.port}${path}`, requestInit(method));
        await res.arrayBuffer();
        if (res.status !== 404) answered.push(`${method} ${path} -> ${res.status}`);
      }
    }
    expect(answered).toEqual([]);
  });

  it('each HOST_ROUTES entry is served on its own path: the probes with no key, /mcp only with one', async () => {
    const statuses: Record<string, number> = {};
    for (const key of INLINE_ROUTES) {
      const [method, path] = key.split(' ');
      const res = await fetch(`http://127.0.0.1:${handle.port}${path}`, requestInit(method));
      await res.arrayBuffer();
      statuses[key] = res.status;
    }
    expect(statuses).toEqual({ 'GET /health': 200, 'GET /ready': 200, 'POST /mcp': 401, 'GET /mcp/stream': 401 });
  });

  it('the live /v1 table is at least as large as the 62 rows the old source parse found', () => {
    expect(V1_ROWS.length).toBeGreaterThanOrEqual(OLD_PARSED_V1_COUNT);
  });

  it('only the two documented webhooks are public', () => {
    expect([...PUBLIC].sort()).toEqual(['POST /v1/connectors/github/events', 'POST /v1/connectors/slack/events']);
  });

  it('AUTHED_ROUTES covers exactly the derived routes minus public routes minus the GET /health and GET /ready probes', () => {
    const expected = derivedRoutes();
    expected.delete('GET /health');
    expected.delete('GET /ready');
    for (const r of PUBLIC) expected.delete(r);

    const actual = new Set(AUTHED_ROUTES.map((r) => `${r.method} ${r.pattern}`));
    const missing = [...expected].filter((r) => !actual.has(r));
    const extra = [...actual].filter((r) => !expected.has(r));
    expect(missing, `AUTHED_ROUTES is missing: ${missing.join(', ')}`).toEqual([]);
    expect(extra, `AUTHED_ROUTES has extra rows not in server.ts: ${extra.join(', ')}`).toEqual([]);
  });

  it('a configured publicJson path needs no Bearer; the unconfigured GET routes beside it still do', async () => {
    await handle.stop();
    handle = await serve({ hippoRoot: root, host: '127.0.0.1', port: 0, publicJson: { '/v1/x-public': { ok: true } } });
    const publicUrl = `http://127.0.0.1:${handle.port}/v1/x-public`;
    for (const res of [
      await fetch(publicUrl),
      await fetch(publicUrl, { headers: { authorization: 'Bearer hk_invalid.deadbeef' } }),
    ]) {
      expect({ status: res.status, body: await res.text() }).toEqual({ status: 200, body: '{"ok":true}' });
    }
    for (const r of AUTHED_ROUTES.filter((route) => route.method === 'GET')) {
      const path = requestPath(r.pattern, r.query);
      const res = await fetch(`http://127.0.0.1:${handle.port}${path}`);
      expect(res.status, `GET ${path} -> ${res.status}: ${await res.text()}`).toBe(401);
    }
  });

  it('every AUTHED_ROUTES row answers 401 to a missing header and to a bad token', async () => {
    const open: string[] = [];
    for (const r of AUTHED_ROUTES) {
      const path = requestPath(r.pattern, r.query);
      for (const [label, headers] of [
        ['missing header', { 'content-type': 'application/json' }],
        ['bad token', { 'content-type': 'application/json', authorization: 'Bearer hk_invalid.deadbeef' }],
      ] as const) {
        const init: RequestInit = { method: r.method, headers };
        if (r.body !== undefined) init.body = r.body;
        const res = await fetch(`http://127.0.0.1:${handle.port}${path}`, init);
        const text = await res.text();
        if (res.status !== 401) open.push(`${r.method} ${path} (${label}) -> ${res.status}: ${text}`);
      }
    }
    expect(open).toEqual([]);
  });
});
