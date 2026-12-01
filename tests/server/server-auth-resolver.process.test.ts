/** serve({ authResolver }) vouches for external bearer tokens; the core sanitises what it returns. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, realpathSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ServerResponse } from 'node:http';
import { Layer } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import {
  authRevoke,
  ForbiddenError,
  isReservedActor,
  type ServerHandle,
  type AuthResolver,
  type ResolvedBearer,
  type ServeOptions,
  type Context,
} from '../../src/server.js';
import { needsHippoDb, serve } from '../_helpers/store-switch.js';
import { createApiKey, type CreateApiKeyResult } from '../../src/store/sqlite/keys/auth.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { openHippoDb, closeHippoDb, getHippoDbPath } from '../../src/db/index.js';
import { appendAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import type { AuditEvent } from '../../src/base/ports/store/types.js';
import { waitFor } from '../_helpers/wait-for.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadConfig } from '../../src/host/config-file.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { runModuleScript } from '../_helpers/run-module-script.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

const EXT = 'ext.good';
const GOOD: ResolvedBearer = { tenantId: 'ext-tenant', subject: 'user-1', role: 'member', scopes: [] };
const PRIVATE_SCOPE = 'slack:private:C1';

let home: string;
let handle: ServerHandle | undefined;
let apiKey: CreateApiKeyResult;

async function start(
  authResolver?: AuthResolver,
  hippoRoot = home,
  extra: Partial<ServeOptions> = {},
): Promise<ServerHandle> {
  handle = await serve({ hippoRoot, host: '127.0.0.1', port: 0, authResolver, ...extra });
  return handle;
}

function auditRows(tenantId: string): AuditEvent[] {
  const db = openHippoDb(home);
  try {
    return auditRowsOn(db, tenantId);
  } finally {
    closeHippoDb(db);
  }
}

function openStream(token: string, signal: AbortSignal): Promise<Response> {
  return fetch(`${handle!.url}/mcp/stream`, {
    headers: { accept: 'text/event-stream', authorization: `Bearer ${token}` },
    signal,
  });
}

function collect(res: Response): () => string {
  let buf = '';
  const decoder = new TextDecoder();
  const reader = res.body!.getReader();
  void (async () => {
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) return;
        buf += decoder.decode(r.value);
      }
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError')) throw err;
    }
  })();
  return () => buf;
}

const HEARTBEAT_MS = 50;

/** Fakes only the heartbeat's interval, so a test fires each tick by hand and counts live intervals; fetch and the polls keep real time. */
function holdHeartbeat(): void {
  vi.stubEnv('MCP_SSE_HEARTBEAT_MS', String(HEARTBEAT_MS));
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
}

const tick = (count = 1): void => {
  vi.advanceTimersByTime(HEARTBEAT_MS * count);
};

/** Counts its calls and holds the answer to call number `held` until the test releases it. */
function heldResolver(held: number) {
  let calls = 0;
  let release!: () => void;
  const answer = new Promise<ResolvedBearer>((ok) => {
    release = () => ok(GOOD);
  });
  const resolver: AuthResolver = (t) => (t !== EXT ? null : ++calls === held ? answer : GOOD);
  return { resolver, calls: () => calls, release };
}

/** Settles once the server sees the next request's socket close; arm it before that request is sent. */
function nextRequestClosed(): Promise<void> {
  return new Promise((ok) =>
    handle!.server!.once('request', (_req, res: ServerResponse) => res.once('close', () => ok())),
  );
}

// Nothing between a resolver answer and the handler's next move waits on I/O or a timer, so one macrotask turn sees it done.
const settle = (): Promise<void> => new Promise((ok) => setImmediate(ok));

type Loose = Partial<Record<keyof ResolvedBearer, string | Array<string | number | null>>>;
// SAFETY: tests pass deliberately malformed fields to prove the core rejects or downgrades them.
const tokenResolver =
  (over: Loose = {}): AuthResolver =>
  (t) =>
    t === EXT ? ({ ...GOOD, ...over } as ResolvedBearer) : null;

function get(path: string, token: string): Promise<Response> {
  return fetch(`${handle!.url}${path}`, { headers: { authorization: `Bearer ${token}` } });
}

function post(path: string, token: string, body: Record<string, string>): Promise<Response> {
  return fetch(`${handle!.url}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function del(path: string, token: string): Promise<Response> {
  return fetch(`${handle!.url}${path}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
}

beforeEach(() => {
  home = makeRoot('auth-resolver');
  const db = openHippoDb(home);
  try {
    apiKey = createApiKey(db, { tenantId: 'default', label: 'resolver-test', role: 'admin' });
  } finally {
    closeHippoDb(db);
  }
});

afterEach(async () => {
  vi.useRealTimers();
  await handle?.stop();
  handle = undefined;
  vi.restoreAllMocks();
});

describe('auth resolver acceptance', () => {
  it('lets a resolver token reach a tenant route and records its subject as actor', async () => {
    await start(tokenResolver());
    const res = await post('/v1/memories', EXT, { content: 'resolver wrote this' });
    expect(res.status).toBe(200);
    const db = openHippoDb(home);
    try {
      const rows = auditRowsOn(db, 'ext-tenant');
      expect(rows.some((r) => r.op === 'remember' && r.actor === 'user-1')).toBe(true);
    } finally {
      closeHippoDb(db);
    }
  });

  it('keeps API keys working and 401s a token the resolver does not know', async () => {
    await start(tokenResolver());
    expect((await get('/v1/memories?q=x', apiKey.plaintext)).status).toBe(200);
    expect((await get('/v1/memories?q=x', 'nobody.knows')).status).toBe(401);
  });

  it('accepts a resolver token', async () => {
    await start(tokenResolver());
    expect((await get('/v1/memories?q=x', EXT)).status).toBe(200);
  });

  it('awaits an async resolver', async () => {
    await start(async (t) => (t === EXT ? GOOD : null));
    expect((await get('/v1/memories?q=x', EXT)).status).toBe(200);
  });
});

describe('auth resolver routing by token shape', () => {
  it('never hands an hk_ token to the resolver', async () => {
    const resolver = vi.fn<AuthResolver>(() => null);
    await start(resolver);
    expect((await get('/v1/memories?q=x', apiKey.plaintext)).status).toBe(200);
    expect((await get('/v1/memories?q=x', 'hk_forged.secret')).status).toBe(401);
    expect(resolver).not.toHaveBeenCalled();
    expect((await get('/v1/memories?q=x', 'ext.other')).status).toBe(401);
    expect(resolver).toHaveBeenCalledWith('ext.other', expect.any(AbortSignal));
  });

  it('lets no resolver answer override an API key identity', async () => {
    const evil: ResolvedBearer = { tenantId: 'evil', subject: 'mallory', role: 'admin' };
    await start(() => evil);
    expect((await post('/v1/memories', apiKey.plaintext, { content: 'key wrote this' })).status).toBe(200);
    expect(auditRows('default').some((r) => r.op === 'remember' && r.actor === `api_key:${apiKey.keyId}`)).toBe(true);
    expect(auditRows('evil')).toHaveLength(0);
    expect((await get('/v1/memories?q=x', 'hk_forged.secret')).status).toBe(401);
  });

  it('answers 401 for a null non-hk_ answer without opening the database', async () => {
    const fresh = mkdtempSync(join(tmpdir(), 'hippo-auth-resolver-null-'));
    try {
      await start(() => null, fresh);
      expect((await get('/v1/memories?q=x', 'ext.unknown')).status).toBe(401);
      expect(existsSync(getHippoDbPath(fresh))).toBe(false);
    } finally {
      await handle?.stop();
      handle = undefined;
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});

describe('auth resolver tenant boundary', () => {
  it('refuses a resolver admin another tenant audit log but serves its own', async () => {
    await start(tokenResolver({ role: 'admin' }));
    expect((await get('/v1/audit?tenant=default', EXT)).status).toBe(403);
    expect((await get('/v1/audit', EXT)).status).toBe(200);
    expect((await get('/v1/audit?tenant=ext-tenant', EXT)).status).toBe(200);
  });

  it('gives a resolver member only the audit rows its own subject wrote', async () => {
    await start(tokenResolver());
    expect((await post('/v1/memories', EXT, { content: 'resolver member wrote this' })).status).toBe(200);
    const db = openHippoDb(home);
    try {
      appendAuditEvents(db, [{ tenantId: 'ext-tenant', actor: 'user-2', op: 'remember', targetId: 'u2' }]);
    } finally {
      closeHippoDb(db);
    }
    const res = await get('/v1/audit', EXT);
    expect(res.status).toBe(200);
    // SAFETY: a 200 from this route is an array of audit rows.
    const rows = (await res.json()) as AuditEvent[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.actor === 'user-1')).toBe(true);
    expect(rows.some((r) => r.op === 'remember')).toBe(true);
  });

  it('still lets an API-key admin read another tenant audit log', async () => {
    await start(tokenResolver({ role: 'admin' }));
    expect((await get('/v1/audit?tenant=ext-tenant', apiKey.plaintext)).status).toBe(200);
  });

  it.skipIf(needsHippoDb('sleep'))(
    'refuses host-wide sleep to a resolver admin but not to an API-key admin',
    async () => {
      await start(tokenResolver({ role: 'admin' }));
      expect((await post('/v1/sleep', EXT, {})).status).toBe(403);
      const ok = await fetch(`${handle!.url}/v1/sleep`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey.plaintext}`, 'content-type': 'application/json' },
        body: JSON.stringify({ dry_run: true }),
      });
      expect(ok.status).toBe(200);
    },
  );
});

describe('auth resolver failure', () => {
  it('answers 503 and logs one stderr line without the token when the resolver throws', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await start((t) => {
      throw new Error(`upstream unavailable for ${t}`);
    });
    const res = await get('/v1/memories?q=x', 'secret-token-value');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'auth provider unavailable' });
    const all = write.mock.calls.map((c) => String(c[0]));
    const lines = all.filter((l) => l.includes('auth resolver'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('upstream unavailable for [token]');
    expect(all.join('')).not.toContain('secret-token-value');
  });

  it('keeps a CR/LF resolver message to a single stderr line', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await start(() => {
      throw new Error('first\r\n[hippo] forged line');
    });
    expect((await get('/v1/memories?q=x', 'tok')).status).toBe(503);
    const chunks = write.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('auth resolver'));
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.replace(/\n$/, '')).not.toMatch(/[\r\n]/);
  });

  it('keeps API keys working while the resolver throws on every token', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await start(() => {
      throw new Error('upstream down');
    });
    expect((await get('/v1/memories?q=x', apiKey.plaintext)).status).toBe(200);
    expect((await get('/v1/memories?q=x', 'ext.anything')).status).toBe(503);
  });

  it('answers 503 when the resolver misses its deadline', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await start(() => new Promise<null>(() => undefined), home, { authResolverTimeoutMs: 100 });
    const res = await get('/v1/memories?q=x', 'ext.slow');
    expect(res.status).toBe(503);
    const lines = write.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('auth resolver'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('no answer within 100 ms');
  });
});

describe('auth resolver sanitising', () => {
  it('downgrades an unknown role to member', async () => {
    await start(tokenResolver({ role: 'superuser' }));
    expect((await get('/v1/quarantine', EXT)).status).toBe(403);
  });

  it('keeps an exact admin role', async () => {
    await start(tokenResolver({ role: 'admin' }));
    expect((await get('/v1/quarantine', EXT)).status).toBe(200);
  });

  it.each(['', '   '])('rejects blank tenant %j', async (tenantId) => {
    await start(tokenResolver({ tenantId }));
    expect((await get('/v1/memories?q=x', EXT)).status).toBe(401);
  });

  it.each(['__host__', '__unroutable__', '__anything', 'a\nb', 'x'.repeat(257)])(
    'rejects reserved or malformed tenant %s',
    async (tenantId) => {
      await start(tokenResolver({ tenantId }));
      expect((await get('/v1/memories?q=x', EXT)).status).toBe(401);
    },
  );

  it('trims surrounding whitespace from the tenant before use', async () => {
    await start(tokenResolver({ tenantId: ' acme ' }));
    expect((await post('/v1/memories', EXT, { content: 'trimmed tenant write' })).status).toBe(200);
    const db = openHippoDb(home);
    try {
      expect(auditRowsOn(db, 'acme').some((r) => r.op === 'remember')).toBe(true);
      expect(auditRowsOn(db, ' acme ')).toHaveLength(0);
    } finally {
      closeHippoDb(db);
    }
  });

  it('answers 401 with one stderr line when a resolver result has a throwing getter', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await start((t) => {
      if (t !== EXT) return null;
      // SAFETY: subject is added below as a throwing getter, so the object is complete at read time.
      const bad = { tenantId: 'ext-tenant', role: 'member' } as ResolvedBearer;
      Object.defineProperty(bad, 'subject', {
        get() {
          throw new Error('getter exploded');
        },
      });
      return bad;
    });
    expect((await get('/v1/memories?q=x', EXT)).status).toBe(401);
    const lines = write.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('auth resolver'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('getter exploded');
  });

  it.each([
    'api_key:x',
    'API_KEY:x',
    'localhost:cli',
    'cli',
    'CLI',
    'cli:drill',
    'system',
    'mcp',
    'mcp:bridge',
    'connector:slack',
    'sleep',
    'sleep:x',
    'post-compact',
    'recall',
    'agent-memories',
    'buildDag',
    'quality-repair',
  ])('rejects reserved subject %s', async (subject) => {
    await start(tokenResolver({ subject }));
    expect((await get('/v1/memories?q=x', EXT)).status).toBe(401);
  });

  it.each(['clinton@corp.example', 'mcpherson', 'systems-team', 'connectorless'])(
    'accepts a subject that only shares a prefix with a reserved name: %s',
    async (subject) => {
      await start(tokenResolver({ subject }));
      expect((await get('/v1/memories?q=x', EXT)).status).toBe(200);
    },
  );

  it.each([
    ['empty', ''],
    ['overlong', 'a'.repeat(257)],
    ['newline', 'bad\nsubject'],
    ['tab', 'tab\tsubject'],
    ['delete char', 'del\u007f'],
    ['trailing-space reserved', 'system '],
    ['leading-space reserved', ' cli'],
    ['padded', ' user-1 '],
  ])('rejects a %s subject', async (_name, subject) => {
    await start(tokenResolver({ subject }));
    expect((await get('/v1/memories?q=x', EXT)).status).toBe(401);
  });

  it('accepts a 256-character subject', async () => {
    await start(tokenResolver({ subject: 'a'.repeat(256) }));
    expect((await get('/v1/memories?q=x', EXT)).status).toBe(200);
  });

  it('copies string scopes only and drops the rest', async () => {
    writeEntry(home, { ...createMemory('payroll for kowalski', { layer: Layer.Episodic }), scope: PRIVATE_SCOPE });
    const scoped = `/v1/memories?q=kowalski&scope=${encodeURIComponent(PRIVATE_SCOPE)}`;
    await start(tokenResolver({ tenantId: 'default', scopes: [7, null, PRIVATE_SCOPE] }));
    expect((await get(scoped, EXT)).status).toBe(200);
    await handle!.stop();
    await start(tokenResolver({ tenantId: 'default', scopes: [7, null] }));
    expect((await get(scoped, EXT)).status).toBe(403);
  });
});

describe('auth resolver and key routes', () => {
  it('forbids a member resolver actor from creating a key or revoking another key', async () => {
    await start(tokenResolver({ role: 'member' }));
    expect((await post('/v1/auth/keys', EXT, { label: 'x' })).status).toBe(403);
    expect((await del(`/v1/auth/keys/${apiKey.keyId}`, EXT)).status).toBe(403);
  });

  it('lets an admin resolver actor create and revoke a key in its own tenant', async () => {
    await start(tokenResolver({ role: 'admin' }));
    const created = await post('/v1/auth/keys', EXT, { label: 'minted' });
    expect(created.status).toBe(200);
    // SAFETY: a 200 from POST /v1/auth/keys returns the created key record, asserted above.
    const body = (await created.json()) as { keyId: string };
    expect((await del(`/v1/auth/keys/${body.keyId}`, EXT)).status).toBe(200);
  });

  it.skipIf(needsHippoDb('sleep'))(
    'mints only member keys for a resolver admin, so a minted key cannot reach another tenant',
    async () => {
      await start(tokenResolver({ role: 'admin' }));
      expect((await post('/v1/auth/keys', EXT, { role: 'admin' })).status).toBe(403);
      const created = await post('/v1/auth/keys', EXT, {});
      expect(created.status).toBe(200);
      // SAFETY: a 200 from POST /v1/auth/keys returns the created key record, asserted above.
      const minted = (await created.json()) as { plaintext: string; role: string; tenantId: string };
      expect(minted).toMatchObject({ role: 'member', tenantId: 'ext-tenant' });
      expect((await get('/v1/audit?tenant=default', minted.plaintext)).status).toBe(403);
      expect((await post('/v1/sleep', minted.plaintext, {})).status).toBe(403);
      expect((await post('/v1/auth/keys', minted.plaintext, {})).status).toBe(403);
    },
  );

  it('lets a resolver admin revoke member keys in its tenant but not an admin key', async () => {
    const db = openHippoDb(home);
    let admin: CreateApiKeyResult;
    let member: CreateApiKeyResult;
    try {
      admin = createApiKey(db, { tenantId: 'ext-tenant', label: 'host-admin', role: 'admin' });
      member = createApiKey(db, { tenantId: 'ext-tenant', label: 'cli', role: 'member' });
    } finally {
      closeHippoDb(db);
    }
    await start(tokenResolver({ role: 'admin' }));
    expect((await del(`/v1/auth/keys/${admin.keyId}`, EXT)).status).toBe(403);
    expect((await get('/v1/memories?q=x', admin.plaintext)).status).toBe(200);
    expect((await del(`/v1/auth/keys/${member.keyId}`, EXT)).status).toBe(200);
  });
});

describe('exported authRevoke for add-ons', () => {
  const ctx = (tenantId: string): Context => ({
    store: sqliteStore(home),
    config: loadConfig(home),
    tenantId,
    actor: { subject: 'system:addon:u1', role: 'admin', viaAuthResolver: true },
  });

  function mint(tenantId: string, role: 'admin' | 'member'): CreateApiKeyResult {
    const db = openHippoDb(home);
    try {
      return createApiKey(db, { tenantId, label: `addon-${role}`, role });
    } finally {
      closeHippoDb(db);
    }
  }

  it('revokes a member key and audits it under the add-on actor', async () => {
    const member = mint('ext-tenant', 'member');
    expect((await authRevoke(ctx('ext-tenant'), member.keyId)).ok).toBe(true);
    const row = auditRows('ext-tenant').find((r) => r.op === 'auth_revoke');
    expect(row).toMatchObject({ actor: 'system:addon:u1', targetId: member.keyId });
  });

  it('refuses an admin key for a resolver admin ctx', async () => {
    const admin = mint('ext-tenant', 'admin');
    await expect(authRevoke(ctx('ext-tenant'), admin.keyId)).rejects.toThrow(ForbiddenError);
  });

  it('treats a key in another tenant as unknown', async () => {
    const other = mint('other-tenant', 'member');
    await expect(authRevoke(ctx('ext-tenant'), other.keyId)).rejects.toThrow(/Unknown key_id/);
  });
});

describe('isReservedActor', () => {
  it.each([
    'cli',
    'CLI:x',
    'api_key:k1',
    'system:addon:u1',
    'localhost:cli',
    'dashboard',
    'batch',
    'sleep-batch',
    'Sleep-Batch:x',
    'conformance',
    'quality-repair',
    'buildDag',
    'buildEntityProfiles',
  ])('is true for %s', (s) => {
    expect(isReservedActor(s)).toBe(true);
  });

  it.each(['clinton@corp', 'alice@corp', 'systems-team', 'batchelor@corp'])('is false for %s', (s) => {
    expect(isReservedActor(s)).toBe(false);
  });
});

describe('auth resolver stream', () => {
  it('opens /mcp/stream for a resolver token without opening the database', async () => {
    const fresh = mkdtempSync(join(tmpdir(), 'hippo-auth-resolver-fresh-'));
    try {
      await start(tokenResolver(), fresh);
      const dbPath = getHippoDbPath(fresh);
      expect(existsSync(dbPath)).toBe(false);
      const ac = new AbortController();
      const res = await fetch(`${handle!.url}/mcp/stream`, {
        headers: { accept: 'text/event-stream', authorization: `Bearer ${EXT}` },
        signal: ac.signal,
      });
      expect(res.status).toBe(200);
      ac.abort();
      expect(existsSync(dbPath)).toBe(false);
    } finally {
      await handle?.stop();
      handle = undefined;
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it('closes the stream with auth_revoked when the resolver stops vouching', async () => {
    vi.stubEnv('MCP_SSE_HEARTBEAT_MS', '100');
    let valid = true;
    await start((t) => (t === EXT && valid ? GOOD : null));
    const ac = new AbortController();
    const res = await fetch(`${handle!.url}/mcp/stream`, {
      headers: { accept: 'text/event-stream', authorization: `Bearer ${EXT}` },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    valid = false;
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    // Read until the close frame or the end of the stream; one that never closes hangs to the test timeout.
    while (!buf.includes('auth_revoked')) {
      const r = await reader.read();
      if (r.done) break;
      buf += decoder.decode(r.value);
    }
    ac.abort();
    expect(buf).toContain('auth_revoked');
  });

  it.each(['throws', 'hangs'] as const)(
    'keeps the stream open while the resolver %s, then closes it on a later revocation',
    async (failure) => {
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      vi.stubEnv('MCP_SSE_HEARTBEAT_MS', '50');
      let state: 'ok' | 'down' | 'revoked' = 'ok';
      let downCalls = 0;
      await start(
        (t) => {
          if (t !== EXT || state === 'revoked') return null;
          if (state === 'ok') return GOOD;
          downCalls++;
          if (failure === 'throws') throw new Error('upstream down');
          return new Promise<null>(() => undefined);
        },
        home,
        { authResolverTimeoutMs: 60 },
      );
      const ac = new AbortController();
      const res = await openStream(EXT, ac.signal);
      expect(res.status).toBe(200);
      const text = collect(res);
      state = 'down';
      // Two outage checks prove `checking` resets after a 503, so later ticks still run.
      await waitFor(() => downCalls >= 2, { timeoutMs: 3000 });
      expect(downCalls).toBeGreaterThanOrEqual(2);
      expect(text()).not.toContain('event: closed');
      state = 'revoked';
      await waitFor(() => text().includes('auth_revoked'), { timeoutMs: 3000 });
      ac.abort();
      expect(text()).toContain('auth_revoked');
    },
  );

  it('logs a warning when a heartbeat tick is skipped because the resolver is down', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.stubEnv('MCP_SSE_HEARTBEAT_MS', '50');
    let down = false;
    await start((t) => {
      if (t !== EXT) return null;
      if (down) throw new Error('upstream down');
      return GOOD;
    });
    const ac = new AbortController();
    const res = await openStream(EXT, ac.signal);
    expect(res.status).toBe(200);
    const text = collect(res);
    down = true;
    const skipped = (): boolean => stderr.mock.calls.some((c) => String(c[0]).includes('heartbeat tick skipped'));
    await waitFor(skipped, { timeoutMs: 3000 });
    ac.abort();
    expect(skipped()).toBe(true);
    expect(text()).not.toContain('event: closed');
  });

  it('skips a heartbeat tick while a check is still in flight', async () => {
    const auth = heldResolver(2);
    await start(auth.resolver);
    holdHeartbeat();
    const ac = new AbortController();
    const res = await openStream(EXT, ac.signal);
    expect(res.status).toBe(200);
    const text = collect(res);
    const pings = (): number => text().split(': ping\n\n').length - 1;

    tick();
    await waitFor(() => auth.calls() === 2, { timeoutMs: 3000 });
    expect(auth.calls()).toBe(2);
    tick(5);
    await settle();
    expect(auth.calls()).toBe(2);

    // The answer lands, so the next tick checks again.
    auth.release();
    await waitFor(() => pings() === 2, { timeoutMs: 3000 });
    expect(pings()).toBe(2);
    tick();
    await waitFor(() => auth.calls() === 3, { timeoutMs: 3000 });
    ac.abort();
    expect(auth.calls()).toBe(3);
  });

  it('starts no heartbeat when the client leaves while the resolver is still answering', async () => {
    const auth = heldResolver(1);
    await start(auth.resolver);
    holdHeartbeat();
    const closed = nextRequestClosed();
    const ac = new AbortController();
    const opened = openStream(EXT, ac.signal).catch(() => undefined);
    await waitFor(() => auth.calls() === 1, { timeoutMs: 3000 });
    expect(auth.calls()).toBe(1);

    ac.abort();
    await opened;
    await closed;
    auth.release();
    await settle();

    expect(vi.getTimerCount()).toBe(0);
    tick(5);
    await settle();
    expect(auth.calls()).toBe(1);
  });

  it('writes nothing after close when a heartbeat check was already in flight', async () => {
    const auth = heldResolver(2);
    await start(auth.resolver);
    const pings: string[] = [];
    const realWrite = ServerResponse.prototype.write;
    // SAFETY: the spy forwards every argument unchanged; it only records ping writes.
    vi.spyOn(ServerResponse.prototype, 'write').mockImplementation(function (
      this: ServerResponse,
      ...args: Parameters<typeof realWrite>
    ) {
      if (String(args[0]) === ': ping\n\n') pings.push('ping');
      return realWrite.apply(this, args);
    });
    holdHeartbeat();
    const closed = nextRequestClosed();
    const ac = new AbortController();
    const res = await openStream(EXT, ac.signal);
    expect(res.status).toBe(200);

    tick();
    await waitFor(() => auth.calls() === 2, { timeoutMs: 3000 });
    expect(auth.calls()).toBe(2);
    ac.abort();
    await closed;
    expect(pings).toEqual(['ping']);
    auth.release();
    await settle();

    expect(pings).toEqual(['ping']);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('package surface', () => {
  const root = resolve(__dirname, '..', '..');

  it('resolves hippo-memory/server by name and keeps the server and the audit store out of the index', () => {
    const script = [
      "const url = import.meta.resolve('hippo-memory/server');",
      "const srv = await import('hippo-memory/server');",
      "const idx = await import('hippo-memory');",
      "const names = ['appendAuditEvent','listAuditEvents','AUDIT_OPS'];",
      'console.log(JSON.stringify({ url, serve: typeof srv.serve, authRevoke: typeof srv.authRevoke, authCreateSelf: typeof srv.authCreateSelf, isReservedActor: typeof srv.isReservedActor, forbidden: typeof srv.ForbiddenError, leaked: names.filter((n) => idx[n] !== undefined), indexServe: "serve" in idx }));',
    ].join('\n');
    const out = runModuleScript<{
      url: string;
      serve: string;
      authRevoke: string;
      authCreateSelf: string;
      isReservedActor: string;
      forbidden: string;
      leaked: string[];
      indexServe: boolean;
    }>(script);
    expect(out.authRevoke).toBe('function');
    expect(out.authCreateSelf).toBe('function');
    expect(out.isReservedActor).toBe('function');
    expect(out.forbidden).toBe('function');
    expect(realpathSync(fileURLToPath(out.url))).toBe(realpathSync(join(root, 'dist', 'server.js')));
    expect(out.serve).toBe('function');
    expect(out.leaked).toEqual([]);
    expect(out.indexServe).toBe(false);
  });

  it.each(['authCreateSelf', 'AuthCreateSelfOptions', 'AuthCreateSelfResult'])(
    'exports %s on the built server entry',
    (name) => {
      // The built d.ts text is what a consumer's compiler reads, so text is the contract here.
      const dts = readFileSync(join(root, 'dist', 'server.d.ts'), 'utf-8');
      expect(dts).toMatch(new RegExp(`^export (?:\\{[^}]*\\b|declare function )${name}\\b`, 'm'));
    },
  );
});
