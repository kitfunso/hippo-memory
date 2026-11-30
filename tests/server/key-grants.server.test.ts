import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { createApiKey, grantScope, type CreateApiKeyOptions } from '../../src/store/sqlite/keys/auth.js';
import type { KeyGrants, KeyGrantsCall, ServeOptions } from '../../src/server.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { MAX_ID_LEN } from '../../src/base/util/limits.js';
import { HOOK_AUDIENCE } from '../../src/base/scope/hook-audience.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { readLocalKey } from '../../src/surface/server/local-key.js';
import { serve } from '../_helpers/store-switch.js';
import { waitFor } from '../_helpers/wait-for.js';

const WIDE = { ratePerSec: 1000, burst: 1000 };
const JSON_BODY = { 'content-type': 'application/json' };
const S = 'slack:private:c1';
const S2 = 'slack:private:c2';
const UNAVAILABLE = { error: 'key grants unavailable' };
const MARKERS = { [S]: 'quartzgrant', [S2]: 'opalgrant' } as const;
type Scope = typeof S | typeof S2;
type HookAnswer = JsonValue | Promise<JsonValue>;

let root: string;
let url = '';
let stop: (() => Promise<void>) | undefined;
let summaryId = '';
let childId = '';
let quartzId = '';

beforeEach(() => {
  vi.stubEnv('HIPPO_V1_RPS', undefined);
  vi.stubEnv('HIPPO_CALLER_RPS', undefined);
  root = makeRoot('key-grants', { config: { contextProjectIsolation: false, embeddings: { enabled: false } } });
  seed();
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(async () => {
  await stop?.();
  stop = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function seed(): void {
  const put = (content: string, scope: string, extra: Parameters<typeof createMemory>[1] = {}): string => {
    const entry = createMemory(content, { scope, owner: 'oid-o', ...extra });
    writeEntry(root, entry);
    return entry.id;
  };
  quartzId = put('quartzgrant rule about the staging deploy window', S);
  put('opalgrant rule about the payroll run', S2);
  summaryId = put('summarygrant overview of the staging deploy window', S, { dagLevel: 2, tags: ['dag-summary'] });
  childId = put('childgrant detail of the staging deploy window', S, { dagLevel: 1, dagParentId: summaryId });
}

async function start(extra: Partial<ServeOptions> = {}): Promise<void> {
  const handle = await serve({
    hippoRoot: root,
    port: 0,
    rateLimits: { perCaller: WIDE, perAddress: WIDE },
    keep: ['dagReads'],
    ...extra,
  });
  url = handle.url;
  stop = handle.stop;
}

async function restart(extra: Partial<ServeOptions> = {}): Promise<void> {
  await stop?.();
  await start(extra);
}

interface Minted {
  readonly plaintext: string;
  readonly keyId: string;
}

function mint(opts: Partial<CreateApiKeyOptions> = {}, grants: readonly string[] = []): Minted {
  const db = openHippoDb(root);
  try {
    const key = createApiKey(db, { tenantId: 'default', role: 'member', ownerSubject: 'oid-m', ...opts });
    for (const scope of grants) grantScope(db, key.keyId, scope);
    return key;
  } finally {
    closeHippoDb(db);
  }
}

interface Reply {
  readonly status: number;
  readonly body: string;
}

async function send(path: string, init: RequestInit): Promise<Reply> {
  const res = await fetch(`${url}${path}`, init);
  return { status: res.status, body: await res.text() };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const localKey = (): string => readLocalKey(root)!;

const recall = (token: string, scope: Scope = S): Promise<Reply> =>
  send(`/v1/memories?q=${MARKERS[scope]}&scope=${encodeURIComponent(scope)}`, { headers: bearer(token) });
const drill = (token: string): Promise<Reply> => send(`/v1/recall/drill/${summaryId}`, { headers: bearer(token) });

interface RpcBody {
  result?: { content: Array<{ text: string }>; isError?: boolean };
  error?: { message: string };
}

async function mcpRecall(token: string): Promise<{ text: string; failed: boolean }> {
  const call = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'hippo_recall', arguments: { query: MARKERS[S], scope: S } },
  };
  const reply = await send('/mcp', {
    method: 'POST',
    headers: { ...bearer(token), ...JSON_BODY, 'x-hippo-project': 'key-grants' },
    body: JSON.stringify(call),
  });
  // SAFETY: /mcp answers a JSON-RPC envelope, whose result and error are the two fields read here.
  const body = JSON.parse(reply.body) as RpcBody;
  return {
    text: body.result?.content[0]?.text ?? body.error?.message ?? '',
    failed: body.error !== undefined || body.result?.isError === true,
  };
}

function idsOf(reply: Reply, field: string): string[] {
  // SAFETY: the routes answer an object whose `field` is a list of rows; each is read for its id only.
  const json = JSON.parse(reply.body) as Record<string, Array<{ id: string }>>;
  return (json[field] ?? []).map((row) => row.id);
}

interface Seen {
  readonly call: KeyGrantsCall;
  readonly signal: AbortSignal;
}

const stderrText = (): string =>
  vi
    .mocked(process.stderr.write)
    .mock.calls.map(([chunk]) => String(chunk))
    .join('');

function keyGrantsLogHeadlines(): string[] {
  return stderrText()
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line): { msg: string } => JSON.parse(line))
    .map((line) => line.msg)
    .filter((msg) => msg.startsWith('key grants hook'));
}

function lengthOf(length: number | { valueOf(): number }): string[] {
  return new Proxy([S], { get: (_target, prop) => (prop === 'length' ? length : S) });
}

interface Hook {
  readonly keyGrants: KeyGrants;
  readonly seen: Seen[];
}

function hookOf(answer: (call: KeyGrantsCall, signal: AbortSignal) => HookAnswer): Hook {
  const seen: Seen[] = [];
  const keyGrants: KeyGrants = (call, signal) => {
    seen.push({ call, signal });
    // SAFETY: a JS hook may return any value, and the malformed answers here are what core must survive.
    return answer(call, signal) as readonly string[] | Promise<readonly string[]>;
  };
  return { keyGrants, seen };
}

describe('a keyGrants hook on an owned member key', () => {
  it('A1: opens a restricted scope for recall, over /mcp and for drill-down, and a server without it stays closed', async () => {
    const m = mint();
    await start({ keyGrants: hookOf(() => [S]).keyGrants });
    const found = await recall(m.plaintext);
    expect(found.status).toBe(200);
    expect(idsOf(found, 'results')).toContain(quartzId);
    const viaMcp = await mcpRecall(m.plaintext);
    expect(viaMcp.failed).toBe(false);
    expect(viaMcp.text).toContain(MARKERS[S]);
    const drilled = await drill(m.plaintext);
    expect(drilled.status).toBe(200);
    expect(idsOf(drilled, 'children')).toEqual([childId]);

    await restart();
    expect((await recall(m.plaintext)).status).toBe(403);
    expect((await drill(m.plaintext)).status).toBe(404);
  });

  it('A2: joins the answer to the key stored grants', async () => {
    const m = mint({}, [S]);
    await start({ keyGrants: hookOf(() => [S2]).keyGrants });
    expect((await recall(m.plaintext, S)).status).toBe(200);
    expect((await recall(m.plaintext, S2)).status).toBe(200);
  });

  it('A3: is never asked for an admin key, an ownerless member key, the local key or a resolver caller', async () => {
    const admin = mint({ role: 'admin' });
    const ownerless = mint({ ownerSubject: undefined });
    const { keyGrants, seen } = hookOf(() => [S]);
    await start({
      keyGrants,
      authResolver: (token) =>
        token === 'resolver-token' ? { tenantId: 'default', subject: 'resolver-user', role: 'member' } : null,
    });
    expect((await recall(admin.plaintext)).status).toBe(200);
    expect((await recall(ownerless.plaintext)).status).toBe(403);
    expect((await recall(localKey())).status).toBe(403);
    expect((await recall('resolver-token')).status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it('A4: is asked with the tenant, the key id, the owner and an AbortSignal', async () => {
    const m = mint();
    const { keyGrants, seen } = hookOf(() => [S]);
    await start({ keyGrants });
    await recall(m.plaintext);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.call).toEqual({ tenantId: 'default', keyId: m.keyId, owner: 'oid-m' });
    expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('A6: is asked on every request, so a grant it drops is gone on the next one', async () => {
    const m = mint();
    let calls = 0;
    await start({ keyGrants: hookOf(() => (calls++ === 0 ? [S] : [])).keyGrants });
    expect((await recall(m.plaintext)).status).toBe(200);
    expect((await recall(m.plaintext)).status).toBe(403);
    expect(calls).toBe(2);
  });

  it('A7: with no hook an owned member key reads a restricted scope only through a stored grant', async () => {
    const bare = mint();
    const granted = mint({}, [S]);
    await start();
    expect((await recall(bare.plaintext)).status).toBe(403);
    expect((await recall(granted.plaintext)).status).toBe(200);
  });

  it('A8: never adds the prompt hook audience, so the key keeps its routes and the prompt route refuses it', async () => {
    const m = mint();
    await start({ keyGrants: hookOf(() => [S, HOOK_AUDIENCE]).keyGrants });
    expect((await recall(m.plaintext)).status).toBe(200);
    const prompt = await send('/v1/context/prompt', {
      method: 'POST',
      headers: { ...bearer(m.plaintext), ...JSON_BODY },
      body: JSON.stringify({ cwd: root, prompt: 'deploy' }),
    });
    expect(prompt.status).toBe(403);
    expect(prompt.body).toContain('takes only a prompt hook key');
  });
});

describe('a keyGrants hook that cannot answer', () => {
  const tooLong = 'x'.repeat(MAX_ID_LEN + 1);
  const bad: ReadonlyArray<readonly [string, (call: KeyGrantsCall) => HookAnswer]> = [
    [
      'throws',
      () => {
        throw new Error('idp down');
      },
    ],
    ['rejects', () => Promise.reject(new Error('idp down'))],
    ['answers a string', () => S],
    ['answers an object', () => ({ length: 1, 0: S })],
    ['answers null', () => null],
    ['answers 1025 entries', () => Array.from({ length: 1025 }, (_, i) => `slack:private:c${i}`)],
    ['answers an entry over the length cap', () => [S, tooLong]],
    ['answers a number among the entries', () => [S, 42]],
    ['answers a null entry', () => [null]],
    ['answers a length that is an object', () => lengthOf({ valueOf: () => 1 })],
    ['answers a length of 1.5', () => lengthOf(1.5)],
    ['answers a negative length', () => lengthOf(-1)],
  ];

  it.each(bad)('A5: %s, so the request is a 503', async (_name, answer) => {
    const m = mint();
    await start({ keyGrants: hookOf(answer).keyGrants });
    const reply = await recall(m.plaintext);
    expect(reply.status).toBe(503);
    expect(JSON.parse(reply.body)).toEqual(UNAVAILABLE);
    expect((await mcpRecall(m.plaintext)).failed).toBe(true);
  });

  it('A5: a rejection with no text is still a logged 503, never a 500', async () => {
    const m = mint();
    const noText = Object.create(null);
    await start({ keyGrants: hookOf(() => Promise.reject(noText)).keyGrants });
    const reply = await recall(m.plaintext);
    expect(reply.status).toBe(503);
    expect(JSON.parse(reply.body)).toEqual(UNAVAILABLE);
    expect(stderrText()).toContain('key grants hook failed');
  });

  it('A5: a string thrown while the answer is read stays out of the log headline', async () => {
    vi.stubEnv('HIPPO_LOG_FORMAT', 'json');
    const m = mint();
    const unreadable = Object.defineProperty([S], 0, {
      get() {
        throw 'MARKER-7f3a';
      },
    });
    await start({ keyGrants: hookOf(() => unreadable).keyGrants });
    const reply = await recall(m.plaintext);
    expect(reply.status).toBe(503);
    expect(JSON.parse(reply.body)).toEqual(UNAVAILABLE);
    const headlines = keyGrantsLogHeadlines();
    expect(headlines).toHaveLength(1);
    expect(headlines.join('\n')).not.toContain('MARKER-7f3a');
  });

  it('A5: an error that cannot be read at all is a 503 with one log line', async () => {
    vi.stubEnv('HIPPO_LOG_FORMAT', 'json');
    const m = mint();
    const hostile = new Error('hostile');
    for (const key of ['message', 'code', 'constructor']) {
      Object.defineProperty(hostile, key, {
        get() {
          throw new Error(`${key} unreadable`);
        },
      });
    }
    const unreadable = Object.defineProperty([S], 0, {
      get() {
        throw hostile;
      },
    });
    await start({ keyGrants: hookOf(() => unreadable).keyGrants });
    const reply = await recall(m.plaintext);
    expect(reply.status).toBe(503);
    expect(JSON.parse(reply.body)).toEqual(UNAVAILABLE);
    const headlines = keyGrantsLogHeadlines();
    expect(headlines).toHaveLength(1);
    expect(headlines[0]).toContain('answered something other than a list');
  });

  it('A5: a hook that never settles is a 503 at keyGrantsTimeoutMs, with its signal aborted', async () => {
    const m = mint();
    const { keyGrants, seen } = hookOf(() => new Promise<never>(() => undefined));
    await start({ keyGrants, keyGrantsTimeoutMs: 50 });
    const reply = await recall(m.plaintext);
    expect(reply.status).toBe(503);
    expect(JSON.parse(reply.body)).toEqual(UNAVAILABLE);
    expect(seen[0]?.signal.aborted).toBe(true);
  });

  it('A5: an answer of 1024 entries, each at the length cap, is admitted', async () => {
    const m = mint();
    const filler = Array.from({ length: 1023 }, (_, i) => `x${i}`.padEnd(MAX_ID_LEN, 'y'));
    await start({ keyGrants: hookOf(() => [...filler, S]).keyGrants });
    expect((await recall(m.plaintext)).status).toBe(200);
  });
});

describe('a keyGrants hook on an open stream', () => {
  it('A10: a hook that fails at a heartbeat skips that tick, and the stream stays open', async () => {
    vi.stubEnv('MCP_SSE_HEARTBEAT_MS', '100');
    const m = mint();
    let failing = false;
    await start({
      keyGrants: hookOf(() => {
        if (failing) throw new Error('idp down');
        return [S];
      }).keyGrants,
    });
    const res = await fetch(`${url}/mcp/stream`, {
      headers: { accept: 'text/event-stream', ...bearer(m.plaintext) },
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let phase: 'open' | 'failing' | 'recovered' = 'open';
    const frames: Array<{ phase: string; text: string }> = [];
    const pump = (async () => {
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        frames.push({ phase, text: decoder.decode(r.value) });
      }
    })();

    await waitFor(() => frames.length > 0, { what: 'the first ping', timeoutMs: 3000 });
    phase = 'failing';
    failing = true;
    await waitFor(() => stderrText().includes('heartbeat tick skipped'), {
      what: 'a skipped heartbeat tick',
      timeoutMs: 3000,
    });
    phase = 'recovered';
    failing = false;
    await waitFor(() => frames.some((f) => f.phase === 'recovered' && f.text.includes(': ping')), {
      what: 'a ping after the hook recovers',
      timeoutMs: 3000,
    });
    await reader.cancel();
    await pump;
    expect(frames.map((f) => f.text).join('')).not.toContain('auth_revoked');
  });
});
