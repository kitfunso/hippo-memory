// A key that a signed-in person made stops within 60 seconds after the company login says that the person left.
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authCreateHookKey, authCreateSelf, serve, type ResolvedBearer, type ServerHandle } from '../../src/server.js';
import { findPerson, forgetPerson } from '../../src/api/memories/forget-person.js';
import { madeBy } from '../../src/base/scope/api-key.js';
import type { KeyMakerCall, ServeOptions } from '../../src/surface/server/types.js';
import { createApiKey, validateApiKey } from '../../src/store/sqlite/keys/auth.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { onHandle } from '../_helpers/test-session.js';
import { waitFor } from '../_helpers/wait-for.js';

const GONE = 'the person who made this API key is no longer in the company login; ask an admin for a new key';
const DOWN = 'company login unavailable';
const OPEN_NOTE = 'zzcedar the made up depot door rota';
const OWN_NOTE = 'zzcedar the maker keeps this to one person';

let server: ServerHandle | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await server?.stop();
  server = undefined;
});

/** Moves the clock the server measures the minute with; no other clock moves. */
function shiftableClock() {
  const realNow = performance.now.bind(performance);
  let shift = 0;
  let held: number | undefined;
  vi.spyOn(performance, 'now').mockImplementation(() => (held ?? realNow()) + shift);
  return {
    pass: (ms: number) => void (shift += ms),
    // A whole number, so 60 seconds more is exact and never rounds to just under the limit.
    hold: () => void (held = Math.ceil(realNow())),
  };
}

type Hook = NonNullable<ServeOptions['keyMakerActive']>;

interface Company {
  readonly root: string;
  readonly url: string;
  readonly asks: KeyMakerCall[];
  /** Who the login knows, as `tenant/person`. */
  readonly staff: Set<string>;
  readonly read: (key: string) => Promise<{ status: number; body: string }>;
  readonly post: (person: string, tenantId?: string) => Promise<string>;
}

const signedIn = (tenantId: string, subject: string): ResolvedBearer => ({ tenantId, subject, role: 'admin' });

async function company(hook?: Hook | 'none', more: Partial<ServeOptions> = {}): Promise<Company> {
  const root = makeRoot('key-maker');
  writeEntry(root, createMemory(OPEN_NOTE));
  writeEntry(root, { ...createMemory(OWN_NOTE), scope: 'personal:private:ann' });
  const staff = new Set(['default/ann', 'default/cal', 'other/ann']);
  const asks: KeyMakerCall[] = [];
  const known: Hook = ({ tenantId, maker }) => staff.has(`${tenantId}/${maker}`);
  const keyMakerActive: Hook = (call, signal) => {
    asks.push(call);
    return (hook === undefined || hook === 'none' ? known : hook)(call, signal);
  };
  server = await serve({
    hippoRoot: root,
    host: '127.0.0.1',
    port: 0,
    autoSleep: false,
    rateLimits: { perCaller: 'off', perAddress: 'off' },
    authResolver: (token) => {
      const [tenantId = '', person = ''] = token.split('/');
      return staff.has(token) ? signedIn(tenantId, person) : null;
    },
    ...(hook !== 'none' && { keyMakerActive }),
    ...more,
  });
  const { url } = server;
  const read = async (key: string) => {
    const res = await fetch(`${url}/v1/memories?q=zzcedar`, { headers: { authorization: `Bearer ${key}` } });
    return { status: res.status, body: await res.text() };
  };
  const post = async (person: string, tenantId = 'default') => {
    const headers = { authorization: `Bearer ${tenantId}/${person}`, 'content-type': 'application/json' };
    const res = await fetch(`${url}/v1/auth/keys`, { method: 'POST', headers, body: '{"label":"made up"}' });
    const made: { plaintext: string } = await res.json();
    return made.plaintext;
  };
  return { root, url, asks, staff, read, post };
}

const serverKey = (root: string): string => onHandle(root, (db) => createApiKey(db, { tenantId: 'default' })).plaintext;

async function selfKey(root: string, person: string, perSubject = 3): Promise<string> {
  const ctx = apiCtx(root, 'default', { subject: person, role: 'admin', viaAuthResolver: true });
  return (await authCreateSelf(ctx, { ttlDays: 30, perSubject })).plaintext;
}

async function hookKey(root: string, person: string): Promise<string> {
  const ctx = apiCtx(root, 'default', { subject: person, role: 'admin', viaAuthResolver: true });
  return (await authCreateHookKey(ctx, { ttlDays: 30 })).plaintext;
}

async function askMcp(url: string, key: string): Promise<number> {
  const body = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'hippo_recall', arguments: { query: 'zzcedar' } },
  };
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  return (await fetch(`${url}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) })).status;
}

async function askPromptHook(url: string, key: string): Promise<{ status: number; body: string }> {
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const res = await fetch(`${url}/v1/context/prompt`, { method: 'POST', headers, body: '{}' });
  return { status: res.status, body: await res.text() };
}

describe('a key ends with the person who made it', () => {
  it.each([
    ['POST /v1/auth/keys', (c: Company, person: string) => c.post(person)],
    ['authCreateSelf', (c: Company, person: string) => selfKey(c.root, person)],
  ])('%s: 401 a minute after the person left, while a colleague and a server key keep access', async (_, make) => {
    const clock = shiftableClock();
    const c = await company();
    const [gone, stays, server] = [await make(c, 'ann'), await make(c, 'cal'), serverKey(c.root)];
    for (const key of [gone, stays, server]) expect((await c.read(key)).body).toContain(OPEN_NOTE);

    c.staff.delete('default/ann');
    clock.pass(60_000);

    const refused = await c.read(gone);
    expect([refused.status, JSON.parse(refused.body).error]).toEqual([401, GONE]);
    expect(await askMcp(c.url, gone)).toBe(401);
    for (const key of [stays, server]) expect((await c.read(key)).body).toContain(OPEN_NOTE);
    expect(await askMcp(c.url, stays)).toBe(200);
    expect(c.asks.filter((a) => a.maker !== 'ann' && a.maker !== 'cal')).toEqual([]);
  });

  it('a prompt hook key that a signed-in admin made ends too', async () => {
    const c = await company();
    const key = await hookKey(c.root, 'ann');
    c.staff.delete('default/ann');
    const refused = await askPromptHook(c.url, key);
    expect([refused.status, refused.body.includes(GONE)]).toEqual([401, true]);
  });

  it('a server without keyMakerActive keeps such a key working', async () => {
    const c = await company('none');
    const key = await c.post('ann');
    c.staff.delete('default/ann');
    expect((await c.read(key)).status).toBe(200);
  });

  it('a key made for somebody else reads no personal note of its maker', async () => {
    const c = await company();
    expect((await c.read(await c.post('ann'))).body).not.toContain(OWN_NOTE);
    expect((await c.read(await selfKey(c.root, 'ann'))).body).toContain(OWN_NOTE);
  });
});

it('two keys made for other people are stored as two people, and both name their maker', async () => {
  const c = await company();
  await c.post('ann');
  await c.post('ann');
  const stored = onHandle(c.root, (db) => db.prepare('SELECT owner_subject FROM api_keys').all());
  expect(new Set(stored.map((row) => JSON.stringify(row))).size).toBe(2);
  const res = await fetch(`${c.url}/v1/auth/keys`, { headers: { authorization: 'Bearer default/ann' } });
  const keys: { maker: string | null }[] = await res.json();
  expect(keys.map((k) => k.maker)).toEqual(['ann', 'ann']);
});

it('a key made for somebody else lists only itself, and the cap on own keys never ends it', async () => {
  const c = await company();
  const [first] = [await c.post('ann'), await c.post('ann')];
  await selfKey(c.root, 'ann', 1);
  await selfKey(c.root, 'ann', 1);
  const res = await fetch(`${c.url}/v1/auth/keys`, { headers: { authorization: `Bearer ${first}` } });
  const keys: { keyId: string }[] = await res.json();
  expect(keys.map((k) => k.keyId)).toEqual([first.split('.')[0]]);
  const all = await fetch(`${c.url}/v1/auth/keys`, { headers: { authorization: 'Bearer default/ann' } });
  expect(await all.json()).toHaveLength(3);
});

describe('how often the company login is asked', () => {
  it('25 requests at once with two keys of one person are one ask', async () => {
    const c = await company(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return true;
    });
    const keys = [await c.post('ann'), await selfKey(c.root, 'ann')];
    const got = await Promise.all(Array.from({ length: 25 }, (_, i) => c.read(keys[i % 2]!)));
    expect(new Set(got.map((r) => r.status))).toEqual(new Set([200]));
    expect(c.asks).toEqual([{ tenantId: 'default', maker: 'ann' }]);
  });

  it('the minute runs from the start of the ask, so a slow login does not make a removal late', async () => {
    const clock = shiftableClock();
    const c = await company(() => {
      if (c.asks.length === 1) clock.pass(3000);
      return true;
    });
    const key = await c.post('ann');
    clock.hold();
    await c.read(key);
    clock.pass(56_900);
    await c.read(key);
    expect(c.asks).toHaveLength(1);
    clock.pass(100);
    await c.read(key);
    expect(c.asks).toHaveLength(2);
  });

  it('the same name in two tenants is two people', async () => {
    const c = await company();
    const [here, there] = [await c.post('ann'), await c.post('ann', 'other')];
    c.staff.delete('default/ann');
    expect([(await c.read(here)).status, (await c.read(there)).status]).toEqual([401, 200]);
  });

  it.each<[string, () => boolean | string | undefined | Promise<boolean>]>([
    [
      'throws',
      () => {
        throw new Error('made up outage');
      },
    ],
    ['rejects', () => Promise.reject(new Error('made up outage'))],
    ['is late', () => new Promise((resolve) => setTimeout(() => resolve(true), 200))],
    ['answers nothing', () => undefined],
    ['answers text', () => 'yes'],
  ])('a login that %s is a 503 for the minute and is asked once', async (_, fault) => {
    const clock = shiftableClock();
    let up = false;
    // SAFETY: a JS host can answer anything; the server must not read it as a yes.
    const c = await company((() => up || fault()) as Hook, { authResolverTimeoutMs: 50 });
    const key = await c.post('ann');
    const refused = await c.read(key);
    expect([refused.status, JSON.parse(refused.body).error]).toEqual([503, DOWN]);
    up = true;
    expect((await c.read(key)).status).toBe(503);
    expect(c.asks).toHaveLength(1);
    clock.pass(60_000);
    expect((await c.read(key)).status).toBe(200);
  });
});

it.each([
  ['says no', false, true],
  ['fails', undefined, false],
] as const)('an open MCP stream when the login %s: closed is %s', async (_, answer, closes) => {
  vi.stubEnv('MCP_SSE_HEARTBEAT_MS', '50');
  const clock = shiftableClock();
  let left = false;
  // SAFETY: undefined stands for a host that answers nothing.
  const c = await company((() => (left ? answer : true)) as Hook);
  const headers = { accept: 'text/event-stream', authorization: `Bearer ${await c.post('ann')}` };
  const abort = new AbortController();
  const stream = await fetch(`${c.url}/mcp/stream`, { headers, signal: abort.signal });
  expect(stream.status).toBe(200);
  let closed = false;
  const text = stream.text().then(
    (t) => ((closed = true), t),
    () => '',
  );
  left = true;
  clock.pass(60_000);
  await waitFor(() => c.asks.length >= 2, { timeoutMs: 3000, what: 'the heartbeat ask' });
  if (closes) expect(await text).toContain('auth_revoked');
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(closed).toBe(closes);
  abort.abort();
});

it('GET /v1/auth/keys names the maker apart from the owner, and never the stored form', async () => {
  const c = await company();
  await c.post('ann');
  await selfKey(c.root, 'cal');
  serverKey(c.root);
  const res = await fetch(`${c.url}/v1/auth/keys`, { headers: { authorization: 'Bearer default/ann' } });
  const text = await res.text();
  const keys: { ownerSubject: string | null; maker: string | null }[] = JSON.parse(text);
  expect(keys.map((k) => [k.maker, k.ownerSubject]).reverse()).toEqual([
    ['ann', null],
    ['cal', 'cal'],
    [null, null],
  ]);
  expect(text).not.toContain('made-by');
});

it('to forget a person by id ends the keys they made for others, and leaves no name on them', async () => {
  const root = makeRoot('key-maker-forget');
  const stored = madeBy('hk_made', 'ann');
  const made = onHandle(root, (db) => createApiKey(db, { tenantId: 'default', ownerSubject: stored }));
  // An older hippo reads the stored form as an owner, so its personal notes carry it.
  writeEntry(root, { ...createMemory(OWN_NOTE), scope: `personal:private:${stored}` });
  const query = { names: ['Made Up Person'], ids: ['user:ann'] };
  expect((await findPerson(apiCtx(root), query)).personalOwn).toBe(1);
  const { keys } = await forgetPerson(apiCtx(root), query, {
    undoPath: join(root, 'undo.json'),
    importSpool: () => Promise.resolve(0),
  });
  expect(keys).toBe(1);
  expect(onHandle(root, (db) => validateApiKey(db, made.plaintext)).valid).toBe(false);
  const left = onHandle(root, (db) => db.prepare('SELECT owner_subject AS o FROM api_keys').all());
  expect(left).toEqual([{ o: null }]);
});
