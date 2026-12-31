// The dashboard binds loopback, but any local process or user could still read every
// memory through it, so the URL in dashboard.url carries a one-time ticket, never the
// per-start token; the first page load trades it for a cookie, and every reply pins what a browser may load.
// In Tailscale mode the login `tailscale serve` vouches for replaces the ticket and cookie for one tailnet name.

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IncomingMessage, ServerResponse, request } from 'node:http';
import { Socket } from 'node:net';
import { printDashboardBanner } from '../../src/surface/cli/dashboard-banner.js';
import { readOrMakeServeSecret } from '../../src/surface/cli/dashboard-serve-secret.js';
import { serve } from '../../src/server.js';
import { serveDashboard, type DashboardHandle } from '../../src/surface/server/dashboard-listener.js';
import { dashboardTickets, passDashboardSession, takeServePrefix } from '../../src/surface/server/dashboard-session.js';
import { sessionCookie, seed } from '../_helpers/dashboard-fixture.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { createCard } from '../_helpers/root-forms.js';
import { onHandle } from '../_helpers/test-session.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { cardDetailOf } from '../_helpers/card-detail.js';

const TOKEN = 'test-dashboard-token-0123456789';

describe('dashboard local access token', () => {
  let home: string;
  let hippoRoot: string;
  let server: DashboardHandle | undefined;
  let port: number;
  /** A fresh one-time ticket from the running dashboard. */
  const ticket = (): string => server!.ticket();
  /** On Windows all stores share one folder, so a port other than 3333 is in the file's name. */
  const urlFile = (at: number): string =>
    process.platform === 'win32'
      ? join(home, '.hippo-global', `dashboard-${at}.url`)
      : join(hippoRoot, 'dashboard.url');

  beforeEach(async () => {
    ({ base: home, root: hippoRoot } = makeStore('dash-token'));
    vi.stubEnv('HIPPO_HOME', join(home, '.hippo-global'));
    server = await serveDashboard({ hippoRoot, port: 0, token: TOKEN, tenantId: 'default' });
    port = server.port;
  });

  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  it('refuses the API and the page without a ticket, and the per-start token in its place', async () => {
    ticket();
    expect((await fetch(`http://127.0.0.1:${port}/api/overview`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${port}/api/overview?token=wrong`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${port}/?token=${TOKEN}`, { redirect: 'manual' })).status).toBe(401);
  });

  it('accepts a ticket in the query and sets an HttpOnly SameSite=Strict cookie', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/overview?token=${ticket()}`);
    expect(res.status).toBe(200);
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    const pair = cookie.split(';')[0]!;
    // The issue time is in the value, so a cookie rebuilt from it must match the one the server sent.
    const issuedAt = Number(pair.slice(pair.indexOf('=') + 1).split('.')[0]);
    expect(pair).toBe(sessionCookie(port, TOKEN, issuedAt));

    const again = await fetch(`http://127.0.0.1:${port}/api/overview`, { headers: { cookie: pair } });
    expect(again.status).toBe(200);
  });

  it('sets a cookie that is neither the token nor the ticket, and refuses the raw token sent as the cookie', async () => {
    const once = ticket();
    const res = await fetch(`http://127.0.0.1:${port}/api/overview?token=${once}`);
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).not.toContain(TOKEN);
    expect(cookie).not.toContain(once);
    expect(cookie.split(';')[0]).toMatch(new RegExp(`^hippo_dashboard_${port}=\\d+\\.[0-9a-f]{64}$`));

    const raw = await fetch(`http://127.0.0.1:${port}/api/overview`, {
      headers: { cookie: `hippo_dashboard_${port}=${TOKEN}` },
    });
    expect(raw.status).toBe(401);
    const rawPage = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { cookie: `hippo_dashboard_${port}=${TOKEN}` },
    });
    expect(rawPage.status).toBe(401);
  });

  it('refuses a session cookie minted for another port', async () => {
    const otherPortSession = sessionCookie(port + 1, TOKEN).split('=')[1];
    const res = await fetch(`http://127.0.0.1:${port}/api/overview`, {
      headers: { cookie: `hippo_dashboard_${port}=${otherPortSession}` },
    });
    expect(res.status).toBe(401);
  });

  it('bounds the cookie to one day, so a browser that restores its session does not keep the token forever', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/overview?token=${ticket()}`);
    expect(res.headers.get('set-cookie')).toMatch(/; Max-Age=86400(;|$)/);
  });

  it('answers a page load that carries a ticket with the cookie and a 303 to the same address without it, never to another host', async () => {
    const first = await fetch(`http://127.0.0.1:${port}/memory/abc?tab=links&token=${ticket()}&q=a%26b`, {
      redirect: 'manual',
    });
    expect([first.status, first.headers.get('location')]).toEqual([303, '/memory/abc?tab=links&q=a%26b']);
    const pair = (first.headers.get('set-cookie') ?? '').split(';')[0]!;
    expect((await fetch(`http://127.0.0.1:${port}/api/overview`, { headers: { cookie: pair } })).status).toBe(200);
    const unspent = ticket();
    const offHost = await fetch(`http://127.0.0.1:${port}//evil.example/x?token=${unspent}`, { redirect: 'manual' });
    expect([offHost.status, offHost.headers.get('location'), offHost.headers.get('set-cookie')]).toEqual([
      400,
      null,
      null,
    ]);
    const after = await fetch(`http://127.0.0.1:${port}/api/overview?token=${unspent}`);
    expect(after.status).toBe(200);
  });

  it('refuses a request another site started before it reads the ticket, which stays unspent, and logs neither secret', async () => {
    const once = ticket();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      for (const site of ['cross-site', 'same-site']) {
        const res = await fetch(`http://127.0.0.1:${port}/memory/abc?token=${once}`, {
          redirect: 'manual',
          headers: { 'sec-fetch-site': site },
        });
        expect([res.status, res.headers.get('set-cookie'), await res.json()]).toEqual([
          403,
          null,
          { error: 'cross-site or non-local request refused' },
        ]);
      }
      const logged = stderr.mock.calls.map((c) => String(c[0])).join('');
      expect([logged.includes(TOKEN), logged.includes(once)]).toEqual([false, false]);
    } finally {
      stderr.mockRestore();
    }
    expect((await fetch(`http://127.0.0.1:${port}/?token=${once}`, { redirect: 'manual' })).status).toBe(303);
  });

  it('sends the five security headers on every kind of reply, with a policy that loads code from this server only and that its own page fits', async () => {
    const base = `http://127.0.0.1:${port}`;
    const redirect = await fetch(`${base}/?token=${ticket()}`, { redirect: 'manual' });
    const signedIn = { headers: { cookie: (redirect.headers.get('set-cookie') ?? '').split(';')[0]! } };
    const page = await fetch(`${base}/`, signedIn);
    const others = [
      redirect,
      await fetch(`${base}/api/overview`, signedIn),
      await fetch(`${base}/api/nope`, signedIn),
      await fetch(`${base}/`),
    ];
    expect(others.map((r) => r.status)).toEqual([303, 200, 404, 401]);
    const policy = page.headers.get('content-security-policy') ?? '';
    for (const reply of [page, ...others]) {
      expect(
        [
          'x-content-type-options',
          'referrer-policy',
          'x-frame-options',
          'cross-origin-opener-policy',
          'content-security-policy',
        ].map((name) => reply.headers.get(name)),
      ).toEqual(['nosniff', 'no-referrer', 'DENY', 'same-origin', policy]);
    }
    const directives = new Map(policy.split('; ').map((d) => [d.split(' ')[0]!, d.split(' ').slice(1)]));
    expect(['default-src', 'script-src', 'connect-src', 'frame-ancestors'].map((name) => directives.get(name))).toEqual(
      [["'none'"], ["'self'"], ["'self'"], ["'none'"]],
    );
    expect(policy).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
    // A page that breaks its own policy renders blank: every script comes from a file, every style block is named by hash.
    const html = await page.text();
    for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      expect([/\ssrc=/.test(script[1]!), script[2]!.trim()]).toEqual([true, '']);
    }
    for (const style of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
      expect(policy).toContain(`'sha256-${createHash('sha256').update(style[1]!).digest('base64')}'`);
    }
  });

  it('mounts no /v1 API, and its session authenticates nothing on the /v1 server', async () => {
    const minted = await fetch(`http://127.0.0.1:${port}/api/overview?token=${ticket()}`);
    const pair = (minted.headers.get('set-cookie') ?? '').split(';')[0]!;
    const onDashboard = await fetch(`http://127.0.0.1:${port}/v1/memories?q=x`, { headers: { cookie: pair } });
    expect(onDashboard.headers.get('content-type')).toBe('text/html; charset=utf-8');

    const v1 = await serve({ hippoRoot, port: 0 });
    try {
      const cookie = `${pair}; ${sessionCookie(v1.port, TOKEN)}`;
      const res = await fetch(`${v1.url}/v1/memories?q=x`, { headers: { cookie } });
      expect(res.status).toBe(401);
    } finally {
      await v1.stop();
    }
  });

  it('keeps the Host-header check ahead of the ticket', async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path: `/api/overview?token=${ticket()}`, headers: { host: 'evil.example' } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  /** The lines the start banner prints with stdout's isTTY forced to `tty`. */
  function bannerLines(tty: boolean): string[] {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args) => {
      lines.push(args.join(' '));
    });
    const savedTty = process.stdout.isTTY;
    process.stdout.isTTY = tty;
    try {
      printDashboardBanner({ hippoRoot, port: 4567, ticket: 'a-ticket-abcdef', staticRoot: null });
      return lines;
    } finally {
      process.stdout.isTTY = savedTty;
      spy.mockRestore();
    }
  }

  it.each([true, false])(
    'keeps the ticket off stdout (a terminal: %s) and writes the full URL to an owner-only file in the hippo root',
    (tty) => {
      const lines = bannerLines(tty);
      expect(lines.join('\n')).not.toContain('a-ticket-abcdef');
      expect(lines).toEqual([
        `Hippo Dashboard running at http://localhost:4567/ (open the URL with its token from ${urlFile(4567)})`,
        'Press Ctrl+C to stop.',
      ]);
      expect(existsSync(urlFile(4567))).toBe(true);
      expect(readFileSync(urlFile(4567), 'utf8')).toBe('http://localhost:4567/?token=a-ticket-abcdef\n');
      if (process.platform !== 'win32') expect(statSync(urlFile(4567)).mode & 0o777).toBe(0o600);
    },
  );

  it('writes a URL that opens the dashboard once and never carries the per-start token', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      printDashboardBanner({ hippoRoot, port, ticket: ticket(), staticRoot: null });
    } finally {
      spy.mockRestore();
    }
    // The file names localhost, which may resolve to ::1; the dashboard listens on 127.0.0.1 only.
    const url = readFileSync(urlFile(port), 'utf8').trim().replace('//localhost:', '//127.0.0.1:');
    expect(url).not.toContain(TOKEN);
    const first = await fetch(url, { redirect: 'manual' });
    expect(first.status).toBe(303);
    const spent = await fetch(url, { redirect: 'manual' });
    expect(spent.status).toBe(401);
    expect(await spent.text()).toContain(
      'Stop `hippo dashboard`, start it again, and open the URL in the file it names.',
    );
    const cookie = (first.headers.get('set-cookie') ?? '').split(';')[0]!;
    expect((await fetch(`http://127.0.0.1:${port}/api/overview`, { headers: { cookie } })).status).toBe(200);
  });

  it('keeps the file in the store folder off Windows and in the profile-private global folder on Windows', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      printDashboardBanner({ hippoRoot, port: 3333, ticket: 'tok-win', staticRoot: null, platform: 'win32' });
      printDashboardBanner({ hippoRoot, port: 4567, ticket: 'tok-two', staticRoot: null, platform: 'win32' });
    } finally {
      spy.mockRestore();
    }
    const link = (name: string) => readFileSync(join(home, '.hippo-global', name), 'utf8');
    expect(link('dashboard.url')).toBe('http://localhost:3333/?token=tok-win\n');
    expect(link('dashboard-4567.url')).toBe('http://localhost:4567/?token=tok-two\n');
  });
});

describe('hippo dashboard start flags', () => {
  let noStore = '';
  /** The cwd and env of a folder with no project store, whose global store `globalHome` names. */
  const inFolder = (globalHome: string) => ({
    cwd: noStore,
    env: { ...process.env, HIPPO_HOME: globalHome, HIPPO_TENANT: '' },
  });

  beforeEach(() => {
    noStore = makeRoot('dash-flags', { init: false });
  });

  it.each([
    [['--tailscale-host', 'box.tail1234.ts.net'], 'needs both --tailscale-host and --tailscale-login'],
    [['--tailscale-login', 'keith@github'], 'needs both --tailscale-host and --tailscale-login'],
    [['--tailscale-host', 'evil.example', '--tailscale-login', 'keith@github'], "must be this machine's .ts.net name"],
    [['--tailscale-host', 'box.tail1234.ts.net', '--tailscale-login', 'two words'], 'must be one ASCII login'],
    [['--tailscale-host', 'box.tail1234.ts.net', '--tailscale-login', 'k\u00e9ith@github'], 'must be one ASCII login'],
  ])('refuses to start with %j', async (flags, message) => {
    const r = await runCliAs(['dashboard', ...flags], inFolder(join(noStore, 'global-home')));
    expect([r.status, r.stderr]).toEqual([1, expect.stringContaining(message)]);
  });

  it('--global looks for the global store HIPPO_HOME names, not the one in the current folder', async () => {
    const r = await runCliAs(['dashboard', '--global', '--port', '0'], inFolder(join(noStore, 'global-home')));
    expect([r.status, r.stderr]).toEqual([1, expect.stringMatching(/No global hippo store at .*global-home/)]);
  });
});

const TS_HOST = 'box.tail1234.ts.net';
const TS_LOGIN = 'keith@github';
const TS_SECRET = '0123456789abcdef0123456789abcdef';
const PHONE = { host: TS_HOST, 'tailscale-user-login': TS_LOGIN };

interface Reply {
  status: number;
  body: string;
}

function send(
  port: number,
  method: string,
  path: string,
  { headers = {}, json, direct = false }: { headers?: Record<string, string>; json?: object; direct?: boolean } = {},
): Promise<Reply> {
  // A request for the tailnet name arrives under the secret path, as `tailscale serve` forwards it.
  const target = !direct && headers.host?.startsWith(TS_HOST) ? `/${TS_SECRET}${path}` : path;
  const text = json === undefined ? undefined : JSON.stringify(json);
  const all = text === undefined ? headers : { 'content-type': 'application/json', ...headers };
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: target, method, headers: all }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end(text);
  });
}

describe('dashboard Tailscale mode', () => {
  let hippoRoot = '';
  let cardId = '';
  let trusted: DashboardHandle;
  let plain: DashboardHandle;

  beforeAll(async () => {
    hippoRoot = makeStore('dash-tailscale').root;
    cardId = (await createCard(hippoRoot, 'default', { title: 'Ship the hub' })).id;
    for (const id of ['mem_ts_pin', 'mem_ts_wrong', 'mem_ts_forget']) seed(hippoRoot, `memory ${id}`, { id });
    const base = { hippoRoot, port: 0, token: TOKEN, tenantId: 'default' };
    trusted = await serveDashboard({ ...base, tailscale: { host: TS_HOST, login: TS_LOGIN, secret: TS_SECRET } });
    plain = await serveDashboard(base);
  });

  afterAll(async () => {
    await trusted?.stop();
    await plain?.stop();
  });

  const comments = '/api/cards/:card/comments';
  const NAVIGATION = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
  it.each([
    ['the trusted login reads the board', 'trusted', 'GET', '/api/cards', PHONE, undefined, 200],
    [
      'the login in another case',
      'trusted',
      'GET',
      '/api/cards',
      { ...PHONE, 'tailscale-user-login': 'Keith@GitHub' },
      undefined,
      200,
    ],
    ['an https port in Host', 'trusted', 'GET', '/api/cards', { ...PHONE, host: `${TS_HOST}:8443` }, undefined, 200],
    [
      'the trusted login posting from its https page',
      'trusted',
      'POST',
      comments,
      { ...PHONE, origin: `https://${TS_HOST}` },
      { body: 'hi' },
      201,
    ],
    [
      'an https port in Host with an Origin that names no port',
      'trusted',
      'POST',
      comments,
      { ...PHONE, host: `${TS_HOST}:8443`, origin: `https://${TS_HOST}` },
      { body: 'hi' },
      403,
    ],
    ['the tailnet name without the login header', 'trusted', 'GET', '/api/cards', { host: TS_HOST }, undefined, 403],
    [
      'another login',
      'trusted',
      'GET',
      '/api/cards',
      { ...PHONE, 'tailscale-user-login': 'eve@github' },
      undefined,
      403,
    ],
    [
      'a foreign Origin',
      'trusted',
      'POST',
      comments,
      { ...PHONE, origin: 'https://evil.example' },
      { body: 'hi' },
      403,
    ],
    [
      'a plain-http Origin',
      'trusted',
      'POST',
      comments,
      { ...PHONE, origin: `http://${TS_HOST}` },
      { body: 'hi' },
      403,
    ],
    [
      'a cross-site fetch of the API',
      'trusted',
      'GET',
      '/api/cards',
      { ...PHONE, 'sec-fetch-site': 'cross-site' },
      undefined,
      403,
    ],
    ['a cross-site navigation to the API', 'trusted', 'GET', '/api/cards', { ...PHONE, ...NAVIGATION }, undefined, 403],
    [
      'a cross-site fetch of the page',
      'trusted',
      'GET',
      '/',
      { ...PHONE, 'sec-fetch-site': 'cross-site' },
      undefined,
      403,
    ],
    [
      'the login header on the loopback name',
      'trusted',
      'GET',
      '/api/cards',
      { 'tailscale-user-login': TS_LOGIN },
      undefined,
      401,
    ],
    ['the tailnet name with the mode off', 'plain', 'GET', '/api/cards', PHONE, undefined, 403],
    ['a comment on an unknown card', 'trusted', 'POST', '/api/cards/card_nope/comments', PHONE, { body: 'hi' }, 404],
    ['an empty comment', 'trusted', 'POST', comments, PHONE, { body: '   ' }, 400],
    ['a comment over 10000 characters', 'trusted', 'POST', comments, PHONE, { body: 'x'.repeat(10_001) }, 400],
    ['a comment that is no text', 'trusted', 'POST', comments, PHONE, { body: 5 }, 400],
  ] as const)('answers %s with the right status', async (_name, server, method, path, headers, json, status) => {
    const port = (server === 'trusted' ? trusted : plain).port;
    expect((await send(port, method, path.replace(':card', cardId), { headers, json })).status).toBe(status);
  });

  it('opens the page from a link another site started, which only shows it to the person who followed it', async () => {
    const { status } = await send(trusted.port, 'GET', '/', { headers: { ...PHONE, ...NAVIGATION } });
    const page = await send(trusted.port, 'GET', '/', { headers: { cookie: sessionCookie(trusted.port, TOKEN) } });
    // The page route's own status (200, or 404 with no UI built), so a 500 from the gate fails too.
    expect([[200, 404].includes(status), status]).toEqual([true, page.status]);
  });

  it('names the login it refused in its log and never in the 403 reply', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const reply = await send(trusted.port, 'GET', '/api/cards', {
        headers: { ...PHONE, 'tailscale-user-login': 'eve@github' },
      });
      expect([reply.status, reply.body.includes('eve@github')]).toEqual([403, false]);
      expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toMatch(/tailscale login refused .*login=eve@github/);
    } finally {
      stderr.mockRestore();
    }
  });

  it('refuses a socket that is not loopback, even with the tailnet name and the login', () => {
    const socket = Object.defineProperty(new Socket(), 'remoteAddress', { value: '100.64.0.1' });
    const req = Object.assign(new IncomingMessage(socket), {
      headers: PHONE,
      method: 'GET',
      url: `/${TS_SECRET}/api/cards`,
    });
    const access = {
      token: TOKEN,
      port: 0,
      tickets: dashboardTickets(),
      tailscale: { host: TS_HOST, login: TS_LOGIN, secret: TS_SECRET },
    };
    takeServePrefix(req, TS_SECRET);
    const gate = () =>
      passDashboardSession({ req, res: new ServerResponse(req), query: new URLSearchParams(), access });
    expect(gate).toThrow(expect.objectContaining({ status: 403 }));
  });

  it('signs nobody in by the login when Host is missing or is not the tailnet name', () => {
    const access = {
      token: TOKEN,
      port: 0,
      tickets: dashboardTickets(),
      tailscale: { host: TS_HOST, login: TS_LOGIN, secret: TS_SECRET },
    };
    const gate = (headers: Record<string, string>) => () => {
      const req = Object.assign(new IncomingMessage(new Socket()), { headers, method: 'GET', url: '/api/cards' });
      return passDashboardSession({ req, res: new ServerResponse(req), query: new URLSearchParams(), access });
    };
    expect(gate({ 'tailscale-user-login': TS_LOGIN })).toThrow(expect.objectContaining({ status: 401 }));
    expect(gate({ host: 'evil.example', 'tailscale-user-login': TS_LOGIN })).toThrow(
      expect.objectContaining({ status: 403 }),
    );
  });

  it('refuses the tailnet name and login sent straight to the port, with no secret path', async () => {
    for (const path of ['/api/cards', `/api/cards/${cardId}/comments`, '/assets/a.js']) {
      const json = path.endsWith('comments') ? { body: 'forged' } : undefined;
      const reply = await send(trusted.port, json ? 'POST' : 'GET', path, { headers: PHONE, json, direct: true });
      expect(reply.status).toBe(403);
    }
  });

  it('refuses the right login on a wrong secret path, and never echoes the secret', async () => {
    const wrong = await send(trusted.port, 'GET', `/${'f'.repeat(32)}/api/cards`, { headers: PHONE, direct: true });
    expect(wrong.status).toBe(403);
    const short = await send(trusted.port, 'GET', `/${TS_SECRET.slice(1)}/api/cards`, { headers: PHONE, direct: true });
    expect(short.status).toBe(403);
    expect(wrong.body + short.body).not.toContain(TS_SECRET);
  });

  it('routes an API path and an asset path under the secret, without the secret in the reply', async () => {
    const api = await send(trusted.port, 'GET', '/api/cards?x=1', { headers: PHONE });
    const asset = await send(trusted.port, 'GET', '/assets/a.js', { headers: PHONE });
    const wrongLogin = await send(trusted.port, 'GET', '/api/cards', {
      headers: { ...PHONE, 'tailscale-user-login': 'eve@github' },
    });
    expect([api.status, wrongLogin.status]).toEqual([200, 403]);
    // A built UI answers the app page, an unbuilt one 404; either way the request passed the gate.
    expect([401, 403]).not.toContain(asset.status);
    expect(api.body + asset.body + wrongLogin.body).not.toContain(TS_SECRET);
  });

  it('keeps the ticket and cookie path for a request without the tailnet name', async () => {
    const withCookie = await send(trusted.port, 'GET', '/api/cards', {
      headers: { cookie: sessionCookie(trusted.port, TOKEN) },
    });
    const bare = await send(trusted.port, 'GET', '/api/cards');
    expect([withCookie.status, bare.status]).toEqual([200, 401]);
  });

  it('keeps the serve secret across a restart, in an owner-only file', () => {
    const root = makeStore('dash-serve-secret').root;
    const first = readOrMakeServeSecret(root, 'linux');
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(readOrMakeServeSecret(root, 'linux')).toBe(first);
    if (process.platform !== 'win32') {
      expect(statSync(join(root, 'dashboard.serve-secret')).mode & 0o777).toBe(0o600);
    }
  });

  it('replaces an empty serve secret file and leaves no temp file behind', () => {
    const root = makeStore('dash-serve-secret-empty').root;
    writeFileSync(join(root, 'dashboard.serve-secret'), '');
    const made = readOrMakeServeSecret(root, 'linux');
    expect(readFileSync(join(root, 'dashboard.serve-secret'), 'utf8').trim()).toBe(made);
    expect(readdirSync(root).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('signs a phone comment with the login and a cookie comment as the dashboard', async () => {
    const phone = await send(trusted.port, 'POST', `/api/cards/${cardId}/comments`, {
      headers: PHONE,
      json: { body: ' from the phone ' },
    });
    const local = await send(trusted.port, 'POST', `/api/cards/${cardId}/comments`, {
      headers: { cookie: sessionCookie(trusted.port, TOKEN) },
      json: { body: 'from the desk' },
    });
    expect([phone.status, JSON.parse(phone.body)]).toEqual([
      201,
      expect.objectContaining({ author: TS_LOGIN, body: 'from the phone' }),
    ]);
    expect([local.status, JSON.parse(local.body)]).toEqual([201, expect.objectContaining({ author: 'dashboard' })]);
    const detail = JSON.parse((await send(trusted.port, 'GET', `/api/cards/${cardId}`, { headers: PHONE })).body);
    expect(detail.comments.slice(0, 2).map((c: { author: string; body: string }) => `${c.author}: ${c.body}`)).toEqual([
      'dashboard: from the desk',
      `${TS_LOGIN}: from the phone`,
    ]);
  });

  it.each([
    ['a pin', '/api/memory/mem_ts_pin/pin', 'mem_ts_pin', { pinned: true }],
    ['a wrong mark', '/api/memory/mem_ts_wrong/wrong', 'mem_ts_wrong', {}],
    ['a forget', '/api/memory/mem_ts_forget/forget', 'mem_ts_forget', {}],
    ['a card comment', '/api/cards/:card/comments', ':card', { body: 'audited' }],
  ])('audits %s from the phone as dashboard:<login>', async (_name, path, target, json) => {
    const id = target.replace(':card', cardId);
    const reply = await send(trusted.port, 'POST', path.replace(':card', cardId), { headers: PHONE, json });
    expect(reply.status).toBeLessThan(300);
    const rows = onHandle(hippoRoot, (db) => auditRowsOn(db)).filter((row) => row.targetId === id);
    expect(rows.at(-1)?.actor).toBe(`dashboard:${TS_LOGIN}`);
  });
});

describe('a dashboard serving another tenant', () => {
  it('comments on its own card, refuses the default tenant card, and stores the comment and its audit row under its tenant', async () => {
    const { root } = makeStore('dash-tenant');
    const own = (await createCard(root, 'acme', { title: 'Acme card' })).id;
    const foreign = (await createCard(root, 'default', { title: 'Default card' })).id;
    const acme = await serveDashboard({ hippoRoot: root, port: 0, token: TOKEN, tenantId: 'acme' });
    try {
      const headers = { cookie: sessionCookie(acme.port, TOKEN) };
      const post = (id: string) =>
        send(acme.port, 'POST', `/api/cards/${id}/comments`, { headers, json: { body: 'hi' } });
      expect([(await post(own)).status, (await post(foreign)).status]).toEqual([201, 404]);
    } finally {
      await acme.stop();
    }
    const audits = onHandle(root, (db) => auditRowsOn(db)).filter((row) => row.op === 'card_comment');
    expect(audits.map((row) => [row.tenantId, row.targetId])).toEqual([['acme', own]]);
    expect((await cardDetailOf(root, 'acme', own))?.comments.map((c) => c.body)).toEqual(['hi']);
    expect((await cardDetailOf(root, 'default', foreign))?.comments).toEqual([]);
  });
});
