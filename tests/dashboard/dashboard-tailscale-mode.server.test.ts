// Tailscale mode: `tailscale serve` proxies the phone from loopback with the tailnet Host, an https Origin and the
// login it vouches for, and that login alone signs the request in; every agent writes the one global board.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request } from 'node:http';
import { serveDashboard, type DashboardHandle } from '../../src/surface/server/dashboard-listener.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runCliAs, runCliOut } from '../_helpers/run-cli-as.js';
import { onHandle } from '../_helpers/test-session.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { sessionCookie } from '../_helpers/dashboard-fixture.js';

const TOKEN = 'test-dashboard-token-tailscale';
const HOST = 'box.tail1234.ts.net';
const LOGIN = 'keith@github';

interface Reply {
  status: number;
  body: string;
}

function send(
  port: number,
  method: string,
  path: string,
  { headers = {}, json }: { headers?: Record<string, string>; json?: object } = {},
): Promise<Reply> {
  const text = json === undefined ? undefined : JSON.stringify(json);
  const all = text === undefined ? headers : { 'content-type': 'application/json', ...headers };
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: all }, (res) => {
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

let globalRoot = '';
let noStore = '';
let cardId = '';
let trusted: DashboardHandle;
let plain: DashboardHandle;

/** The cwd and env of an agent in a folder with no project store, whose global store is `globalRoot`. */
const anywhere = () => ({ cwd: noStore, env: { ...process.env, HIPPO_HOME: globalRoot, HIPPO_TENANT: '' } });

beforeAll(async () => {
  globalRoot = makeRoot('dash-tailscale');
  noStore = makeRoot('no-store', { init: false });
  const out = await runCliOut(['card', 'create', '--title', 'Ship the hub', '--global'], anywhere());
  cardId = /Created card (\S+)/.exec(out)![1]!;
  const base = { hippoRoot: globalRoot, port: 0, token: TOKEN, tenantId: 'default' };
  trusted = await serveDashboard({ ...base, tailscale: { host: HOST, login: LOGIN } });
  plain = await serveDashboard(base);
});

afterAll(async () => {
  await trusted?.stop();
  await plain?.stop();
});

const PHONE = { host: HOST, 'tailscale-user-login': LOGIN };

describe('hippo card --global', () => {
  it('lists the global board from a folder with no project store, where a plain card list finds none', async () => {
    const global = await runCliAs(['card', 'list', '--global'], anywhere());
    expect([global.status, global.stdout]).toEqual([0, `${cardId}\tready\tShip the hub\n`]);
    const local = await runCliAs(['card', 'list'], anywhere());
    expect([local.status, local.stderr]).toEqual([1, expect.stringContaining('No hippo store')]);
  });
});

describe('dashboard Tailscale mode', () => {
  it.each([
    [['--tailscale-host', HOST], 'needs both --tailscale-host and --tailscale-login'],
    [['--tailscale-login', LOGIN], 'needs both --tailscale-host and --tailscale-login'],
    [['--tailscale-host', 'evil.example', '--tailscale-login', LOGIN], "must be this machine's .ts.net name"],
    [['--tailscale-host', HOST, '--tailscale-login', 'two words'], 'must be one login with no spaces'],
  ])('refuses to start with %j', async (flags, message) => {
    const r = await runCliAs(['dashboard', ...flags], anywhere());
    expect([r.status, r.stderr]).toEqual([1, expect.stringContaining(message)]);
  });

  const comments = '/api/cards/:card/comments';
  it.each([
    ['the trusted login reads the board', 'trusted', 'GET', '/api/cards', PHONE, undefined, 200],
    [
      'the trusted login posts from its https page',
      'trusted',
      'POST',
      comments,
      { ...PHONE, origin: `https://${HOST}` },
      { body: 'hi' },
      201,
    ],
    ['the tailnet name without the login header', 'trusted', 'GET', '/api/cards', { host: HOST }, undefined, 403],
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
      'a plain-http Origin for the tailnet name',
      'trusted',
      'POST',
      comments,
      { ...PHONE, origin: `http://${HOST}` },
      { body: 'hi' },
      403,
    ],
    [
      'the login header on the loopback name, which still needs a ticket',
      'trusted',
      'GET',
      '/api/cards',
      { 'tailscale-user-login': LOGIN },
      undefined,
      401,
    ],
    ['the tailnet name with the mode off', 'plain', 'GET', '/api/cards', PHONE, undefined, 403],
    ['a comment on an unknown card', 'trusted', 'POST', '/api/cards/card_nope/comments', PHONE, { body: 'hi' }, 404],
    ['an empty comment', 'trusted', 'POST', comments, PHONE, { body: '   ' }, 400],
    ['a comment over 1000 characters', 'trusted', 'POST', comments, PHONE, { body: 'x'.repeat(1001) }, 400],
  ] as const)('answers %s with the right status', async (_name, server, method, path, headers, json, status) => {
    const port = (server === 'trusted' ? trusted : plain).port;
    expect((await send(port, method, path.replace(':card', cardId), { headers, json })).status).toBe(status);
  });

  it('signs a phone comment with the login and audits it as that login, and a cookie comment as the dashboard', async () => {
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
      expect.objectContaining({ author: LOGIN, body: 'from the phone' }),
    ]);
    expect([local.status, JSON.parse(local.body)]).toEqual([201, expect.objectContaining({ author: 'dashboard' })]);

    const detail = JSON.parse((await send(trusted.port, 'GET', `/api/cards/${cardId}`, { headers: PHONE })).body);
    expect(detail.comments.slice(0, 2).map((c: { author: string; body: string }) => `${c.author}: ${c.body}`)).toEqual([
      'dashboard: from the desk',
      `${LOGIN}: from the phone`,
    ]);
    const audited = onHandle(globalRoot, (db) => auditRowsOn(db)).filter((row) => row.op === 'card_comment');
    expect(audited.slice(-2).map((row) => [row.actor, row.targetId])).toEqual([
      [`dashboard:${LOGIN}`, cardId],
      ['dashboard', cardId],
    ]);
  });
});
