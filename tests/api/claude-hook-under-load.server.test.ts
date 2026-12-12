import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { adminActor } from '../../src/api/index.js';
import { authCreateHookKey } from '../../src/api/auth/hook-key.js';
import type { SqliteExecutor } from '../../src/store/sqlite/runtime/executor.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { createSqliteExecutor } from '../_helpers/env-global-workers.js';
import { RECALL_ON } from '../_helpers/hook-route-orders.js';
import { makeStore } from '../_helpers/make-root.js';
import { promptHookServer } from '../_helpers/prompt-hook-server.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { heldPosts } from '../_helpers/store-call-holds.js';
import { newRoot, start, undoAll } from '../_helpers/store-worker-server.js';

afterEach(undoAll);

const PIN = 'the pin every turn of the session needs';
const OTHER_PIN = 'the pin of a store this server does not serve';
const GLOBAL_PIN = 'the pin of the global store';
const PROMPT = 'what does the deploy need first';
const RECALLED = 'the deploy needs a signed release tag first';
const RECALL_HEADING = '## Prompt-Relevant Memory';
const AMBIENT_READ = 'contextReads.ambientCandidates';
const QUEUE_FULL = 'the store worker has a full queue';
const LONG_RECALL_MS = 20_000;
const SHORT_RECALL_MS = 1_000;
const HASH_HELD_MS = 1_500;
const NO_REQUEST = { requestId: undefined };

type CallArgs = Parameters<SqliteExecutor['call']>;
type Before = (pool: SqliteExecutor, call: CallArgs) => void;
type After = (pool: SqliteExecutor, call: CallArgs, answer: Promise<unknown>) => void;

/** Every store worker call of the test, seen before and after it reaches its pool. */
function poolCalls(before: Before, after: After = () => {}) {
  const proto: SqliteExecutor = Object.getPrototypeOf(createSqliteExecutor(newRoot('hook-load-proto')));
  const realCall = proto.call;
  const direct = <T>(pool: SqliteExecutor, ...call: CallArgs): Promise<T> =>
    realCall.call<SqliteExecutor, CallArgs, Promise<T>>(pool, ...call);
  const onPool = <V>(value: V): value is V & SqliteExecutor =>
    value instanceof Object && Object.getPrototypeOf(value) === proto;
  const spy = vi.spyOn(proto, 'call');
  spy.mockImplementation(<T>(...call: CallArgs): Promise<T> => {
    const pool = spy.mock.contexts.at(-1);
    if (!onPool(pool)) throw new Error('expected a store executor receiver');
    before(pool, call);
    const answer = direct<T>(pool, ...call);
    after(pool, call, answer);
    return answer;
  });
  return direct;
}

describe('the HTTP prompt hook with a full reader queue', () => {
  it.each([
    ['the recall', AMBIENT_READ, 'project'],
    ['the last-sent ledger read', 'ledger.lastSent', 'project'],
    ['the last-sent ledger read of a prompt on the global store alone', 'ledger.lastSent', 'global'],
  ] as const)(
    'gives the last free reader slot to the pins ahead of %s, so it answers the pins',
    async (_name, optional, store) => {
      vi.stubEnv('HIPPO_STORE_QUEUE_MAX', '1');
      vi.stubEnv('HIPPO_PROMPT_RECALL_MS', String(LONG_RECALL_MS));
      const route = await promptHookServer('hook-load-queue', { config: RECALL_ON, pin: PIN, recalled: RECALLED });
      const pin = store === 'global' ? GLOBAL_PIN : PIN;
      if (store === 'global') writeEntry(route.home, { ...createMemory(GLOBAL_PIN), pinned: true });
      const elsewhere = fs.mkdtempSync(resolve(tmpdir(), 'hook-load-elsewhere-'));
      const post = (sessionId: string): Promise<Response> =>
        store === 'project'
          ? route.postPrompt(sessionId)
          : fetch(`${route.server.url}/v1/context/prompt`, {
              method: 'POST',
              headers: route.headers,
              body: JSON.stringify({
                session_id: sessionId,
                prompt: PROMPT,
                cwd: elsewhere,
                hook_event_name: 'UserPromptSubmit',
              }),
            });
      let homePool: SqliteExecutor | undefined;
      let optionalPool: SqliteExecutor | undefined;
      let armed = false;
      let freeReaders = (): void => {};
      const fillers: Promise<unknown>[] = [];
      const direct = poolCalls(
        (pool, [op]) => {
          if (op === 'base.findApiKey') homePool ??= pool;
          if (op === optional && (optional !== AMBIENT_READ || pool === homePool)) optionalPool ??= pool;
          if (!armed || op !== optional || pool !== optionalPool) return;
          armed = false;
          for (let i = 0; i < 3; i++) fillers.push(direct(pool, 'readiness.ping', [], { mode: 'read', ...NO_REQUEST }));
        },
        (pool, _call, answer) => {
          if (pool !== optionalPool) return;
          answer.then(undefined, (err) => {
            if (String(err).includes(QUEUE_FULL)) freeReaders();
          });
        },
      );
      const warm = await post('warm');
      expect(warm.status, await warm.text()).toBe(200);
      if (optionalPool === undefined) throw new Error(`the warm turn sent no ${optional}`);
      await direct(optionalPool, 'readiness.ping', [], { mode: 'pinned-read', ...NO_REQUEST });
      const held = heldPosts((job) => job.op === 'readiness.ping');
      freeReaders = held.release;
      armed = true;
      try {
        const res = await post('s-queue');
        const text = await res.text();
        expect(res.status, text).toBe(200);
        expect(text).toContain(pin);
      } finally {
        held.release();
        await Promise.allSettled(fillers);
        fs.rmSync(elsewhere, { recursive: true, force: true });
      }
    },
  );
});

describe('the HTTP prompt hook with a slow store-hash read', () => {
  it('starts the recall budget only after the store-hash read, so a slow one leaves the recall in the reply', async () => {
    vi.stubEnv('HIPPO_PROMPT_RECALL_MS', String(SHORT_RECALL_MS));
    const config = { ...RECALL_ON, deliveryLedger: { enabled: true } };
    const route = await promptHookServer('hook-load-hash', { config, pin: PIN, recalled: RECALLED });
    let projectPool: SqliteExecutor | undefined;
    const direct = poolCalls((pool, [op]) => {
      if (op === 'base.continuity') projectPool ??= pool;
    });
    const warm = await route.postPrompt('warm');
    expect(warm.status, await warm.text()).toBe(200);
    if (projectPool === undefined) throw new Error('the warm turn read no task state');
    const held = heldPosts((job) => job.op === 'readiness.ping' || job.op === 'folderFiles.home');
    const busy = direct(projectPool, 'readiness.ping', [], { mode: 'pinned-read', ...NO_REQUEST });
    const release = setTimeout(held.release, HASH_HELD_MS);
    try {
      const res = await route.postPrompt('s-hash', { 'x-claude-hippo-dedupe': 'off' });
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(text).toContain(PIN);
      expect(text).toContain(RECALL_HEADING);
    } finally {
      clearTimeout(release);
      held.release();
      await busy;
    }
  });
});

async function mintHookKey(root: string): Promise<string> {
  const ctx = apiCtx(root, 'default', adminActor('test'));
  try {
    return (await authCreateHookKey(ctx, { label: 'prompt-hook' })).plaintext;
  } finally {
    await ctx.store.close();
  }
}

/** POSTs the head at once and the body only once `beforeBody` settles, as a slow client would. */
function slowPost(url: string, key: string, body: string, beforeBody: () => Promise<void>) {
  return new Promise<{ status: number; body: string }>((settle, fail) => {
    const headers = {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
    };
    const req = request(`${url}/v1/context/prompt`, { method: 'POST', headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        text += chunk;
      });
      res.on('end', () => settle({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', fail);
    req.flushHeaders();
    beforeBody().then(() => req.end(body), fail);
  });
}

describe('a project server whose .hippo is swapped while a prompt is in flight', () => {
  it('resolves the folder again once the body is in, and refuses the store it now names with 403', async () => {
    vi.stubEnv('HIPPO_HOME', newRoot('hook-load-swap-home'));
    const own = makeStore('hook-load-served');
    const other = makeStore('hook-load-other');
    writeEntry(own.root, { ...createMemory(PIN), pinned: true });
    writeEntry(other.root, { ...createMemory(OTHER_PIN), pinned: true });
    const hookKey = await mintHookKey(own.root);
    const server = await start(own.root);
    const servedDir = fs.realpathSync.native(own.root);
    const otherDir = fs.realpathSync.native(other.root);
    let keyRead: () => void = () => {};
    const keyLookedUp = new Promise<void>((done) => {
      keyRead = done;
    });
    poolCalls(
      () => {},
      (_pool, [op], answer) => {
        if (op === 'base.findApiKey') answer.then(keyRead, keyRead);
      },
    );
    const native = fs.realpathSync.native;
    const swaps: string[] = [];
    const swapped = (p: fs.PathLike): string => {
      const at = native(p);
      if (resolve(at) !== servedDir) return at;
      swaps.push(at);
      return otherDir;
    };
    const body = JSON.stringify({
      session_id: 's-swap',
      prompt: PROMPT,
      cwd: own.base,
      hook_event_name: 'UserPromptSubmit',
    });
    const reply = await slowPost(server.url, hookKey, body, async () => {
      await keyLookedUp;
      // SAFETY: real-path.ts calls realpathSync.native with a path alone, so only the string overload runs.
      vi.spyOn(fs.realpathSync, 'native').mockImplementation(swapped as typeof native);
    });
    expect(reply.status, reply.body).toBe(403);
    expect(reply.body).toContain('only a server on the global store');
    expect(reply.body).not.toContain(PIN);
    expect(reply.body).not.toContain(OTHER_PIN);
    expect(swaps).toHaveLength(1);
  });
});
