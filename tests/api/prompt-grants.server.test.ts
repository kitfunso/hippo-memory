// In a mapped project, the prompt, /v1/context and a recall show its team scope and no other grant.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../../src/api/index.js';
import { embeddingIndexIdentity } from '../../src/base/embeddings/index-identity.js';
import { setMeta } from '../../src/db/index.js';
import { EMBEDDING_MODEL_META_KEY, upsertVectors } from '../../src/db/vector-store.js';
import { authCreateHookKey } from '../../src/api/auth/hook-key.js';
import { bindSessionOwner } from '../../src/api/auth/session-owners.js';
import { contextGet } from '../../src/api/context/context.js';
import { captureScope, notePrivateRead } from '../../src/api/private-reads.js';
import { buildPromptHookContext } from '../../src/api/prompt-hook.js';
import { retrieve } from '../../src/api/index.js';
import type { Context, ContextWith } from '../../src/api/types.js';
import type { OptionalGroup } from '../../src/base/ports/store.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { DAY_MS, MINUTE_MS } from '../../src/base/util/time.js';
import { serve, type AddonRoute, type ProjectWriteGate, type ServerHandle } from '../../src/server.js';
import { createApiKey, grantScope } from '../../src/store/sqlite/keys/auth.js';
import { withEntryInfra } from '../../src/surface/entry-infra.js';
import { promptHookContext } from '../../src/surface/server/prompt-hook-context.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { recordStatementsAsync } from '../_helpers/count-statements.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { hashedVector, startHashedEmbeddings, type HashedEmbeddings } from '../_helpers/hashed-embedding-server.js';
import { makeStore } from '../_helpers/make-root.js';
import { restubBeforeEach } from '../_helpers/restub-before-each.js';
import { saveActiveTaskSnapshot, saveSessionHandoff, writeEntry } from '../_helpers/root-forms.js';
import { onHandle } from '../_helpers/test-session.js';

const T1 = 'team:private:pay';
const T2 = 'team:private:web';
const C1 = 'slack:private:c1';
const CONFIG = {
  embeddings: { enabled: false },
  sharedStore: true,
  pinnedInject: { promptRecall: true, promptRecallThreshold: 0.1, promptRecallMinShared: 1 },
};
const HOMES = new Map([
  ['pay', T1],
  ['web', T2],
]);

/** `pay` and `web` are team projects, an `out-` owner is in neither, and `hang` never answers. */
const gate: ProjectWriteGate = ({ project, actor }) => {
  if (project === 'hang') return new Promise<never>(() => {});
  const scope = HOMES.get(project ?? '');
  if (scope === undefined) return null;
  return actor.owner?.startsWith('out-') ? 'not your team' : { scope };
};

interface Person {
  readonly owner: string;
  readonly key: string;
  readonly actor: Actor;
}

let root: string;
let server: ServerHandle;
let people = 0;

const projectOf = (name: JsonValue | undefined) => ({ name: String(name), legacyName: String(name), aliases: [] });
const json = <T>(value: T): JsonValue => JSON.parse(JSON.stringify(value));

const ROUTES: readonly AddonRoute[] = [
  {
    path: '/v1/t/prompt',
    handler: async ({ ctx, body }) => {
      const req = {
        sessionId: String(body.session),
        project: projectOf(body.project),
        payload: { prompt: 'what release tag does the zzfound deploy need first' },
      };
      return json(await promptHookContext(ctx, req, { sharedStore: true }));
    },
  },
  {
    path: '/v1/t/recall',
    handler: async ({ ctx }) =>
      json(
        await retrieve(withEntryInfra(ctx), {
          query: 'zzopen',
          window: { includeContinuity: true },
          filter: { project: projectOf('pay') },
        }),
      ),
  },
];

/** A member of no team by name, holding the team grant and a channel grant. */
function person(prefix = 'ada', role: 'member' | 'admin' = 'member', scopes = [T1, T2, C1]): Person {
  const owner = `${prefix}-${++people}`;
  const minted = onHandle(root, (db) => {
    const key = createApiKey(db, { tenantId: 'default', role, ownerSubject: owner });
    for (const scope of scopes) grantScope(db, key.keyId, scope);
    return key;
  });
  const actor: Actor = { subject: `api_key:${minted.keyId}`, role, owner, scopes };
  return { owner, key: minted.plaintext, actor };
}

/** An open handoff of this person's own, in the team scope of `pay`. */
function handoff(who: Person): void {
  const key = { owner: who.owner, project: ['pay'] };
  const row = { version: 1 as const, sessionId: `h-${who.owner}`, summary: `zzopen zzhandoff ${who.owner}`, scope: T1 };
  saveSessionHandoff(root, 'default', row, key);
}

function seed(id: string, content: string, row: { scope?: string; project?: string; pinned?: boolean; old?: boolean }) {
  const made = createMemory(content, { tags: row.pinned ? ['from-user'] : [] });
  writeEntry(root, {
    ...made,
    id: `mem_${id}`,
    scope: row.scope ?? null,
    originProject: row.project ?? 'pay',
    pinned: row.pinned === true,
    ...(row.old && { created: '2026-01-01T00:00:00.000Z' }),
  });
}

beforeAll(async () => {
  root = makeStore('prompt-grants', { config: CONFIG }).root;
  seed('old', 'The deploy of zzfound needs a signed release tag first', { scope: T1, old: true });
  for (const n of [1, 2, 3, 4, 5]) seed(`open${n}`, `zzopen note number ${n}`, {});
  seed('row', 'zzrow team decision', { scope: T1 });
  seed('rule', 'zzrule always sign the team tag', { scope: T1, pinned: true });
  seed('anywhere', 'zzanywhere team note of no project', { scope: T1, project: '', pinned: true });
  seed('channel', 'zzchannel channel rule', { scope: C1, pinned: true });
  server = await serve({
    hippoRoot: root,
    port: 0,
    projectWriteGate: gate,
    routes: ROUTES,
    rateLimits: { perAddress: 'off', perCaller: 'off' },
  });
});
afterAll(() => server.stop());
afterEach(() => vi.useRealTimers());

async function call(who: Person, path: string, body?: JsonValue, more: Record<string, string> = {}): Promise<string> {
  const headers = { authorization: `Bearer ${who.key}`, 'content-type': 'application/json', ...more };
  const init = body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) };
  const reply = await fetch(`${server.url}${path}`, init);
  const text = await reply.text();
  expect(reply.status, text).toBe(200);
  return text;
}

const SURFACES: ReadonlyArray<readonly [string, (who: Person, project: string) => Promise<string>, readonly string[]]> =
  [
    [
      'the prompt',
      (who, project) => call(who, '/v1/t/prompt', { session: `p-${who.owner}`, project }),
      ['zzrule', 'zzhandoff', 'zzfound', 'zzanywhere'],
    ],
    [
      'GET /v1/context',
      (who, project) => call(who, `/v1/context?project=${project}`),
      ['zzrow', 'zzrule', 'zzhandoff', 'zzanywhere'],
    ],
    ['GET /v1/context with a query', (who, project) => call(who, `/v1/context?project=${project}&q=zzrow`), ['zzrow']],
  ];

const found = (text: string, words: readonly string[]) => words.filter((word) => text.includes(word));

describe('the team scope of a mapped project', () => {
  it.each(SURFACES)('shows on %s to a member and an admin, and to no one else', async (_name, read, words) => {
    for (const who of [person(), person('boss', 'admin')]) {
      handoff(who);
      const text = await read(who, 'pay');
      expect(found(text, words)).toEqual(words);
      // An admin reads each scope anyway only by name, never on a prompt.
      expect(text).not.toContain('zzchannel');
    }
    const outsider = person('out');
    handoff(outsider);
    expect(found(await read(outsider, 'pay'), words)).toEqual([]);
  });

  it.each(SURFACES)('stays out of %s in another project', async (_name, read, words) => {
    const ada = person();
    expect(found(await read(ada, 'web'), words)).toEqual([]);
  });

  it('shows and marks nothing for a member the gate admits with no grant on the scope', async () => {
    const eve = person('eve', 'member', [C1]);
    handoff(eve);
    const words = ['zzrow', 'zzrule', 'zzhandoff', 'zzfound', 'zzanywhere'];
    const texts = [
      await call(eve, '/v1/t/prompt', { session: `p-${eve.owner}`, project: 'pay' }),
      await call(eve, '/v1/context?project=pay'),
    ];
    expect(found(texts.join('\n'), words)).toEqual([]);
    const sql = 'SELECT COUNT(*) AS n FROM private_reads WHERE owner = ?';
    expect(onHandle(root, (db) => db.prepare(sql).get(eve.owner)?.n)).toBe(0);
  });

  it('counts the team rows in the ambient summary', async () => {
    const total = async (who: Person): Promise<number> =>
      // SAFETY: a context reply with rows holds the ambient summary; a missing count fails the assertion.
      (JSON.parse(await call(who, '/v1/context?project=pay')) as { ambientState: { totalMemories: number } })
        .ambientState.totalMemories;
    expect((await total(person())) - (await total(person('out')))).toBe(4);
  });

  it("shows the person's own handoff of that scope in a recall", async () => {
    const ada = person();
    handoff(ada);
    // A recall's handoff is the one of the active snapshot's session.
    const snapshot = { task: 'zztask', summary: 's', nextStep: 'n', sessionId: `h-${ada.owner}`, scope: T1 };
    saveActiveTaskSnapshot(root, 'default', snapshot, { owner: ada.owner, project: ['pay'] });
    const text = await call(ada, '/v1/t/recall', {});
    expect(found(text, ['zztask', 'zzhandoff'])).toEqual(['zztask', 'zzhandoff']);
  });

  it('answers with the open rows when the gate never does', async () => {
    const started = Date.now();
    const text = await call(person(), '/v1/t/prompt', { session: 's-hang', project: 'hang' });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(text).not.toContain('zzanywhere');
    const rows = await call(person(), '/v1/context?project=hang&cross_project=1');
    expect(rows).toContain('zzopen');
    expect(rows).not.toContain('zzanywhere');
  });
});

describe('the vector arm of a context query', () => {
  let embeddings: HashedEmbeddings;
  let store: string;
  let vectors: ServerHandle;
  beforeAll(async () => {
    embeddings = await startHashedEmbeddings();
    vi.stubEnv('OPENAI_API_KEY', 'test-key-not-secret');
    const model = 'hashed-16';
    const config = {
      ...CONFIG,
      embeddings: { provider: 'openai', model, apiBaseUrl: embeddings.url },
      physics: { enabled: false },
    };
    store = makeStore('prompt-grants-vectors', { config }).root;
    // One word that the query only nearly spells, so the word search misses the row and its vector does not.
    const row = { ...createMemory('kubernetesrollout'), id: 'mem_vec', scope: T1, originProject: 'pay' };
    writeEntry(store, row);
    // Without a word match of its own, the word search hands back every row.
    writeEntry(store, { ...createMemory('qkubernetesrollouts open note'), originProject: 'pay' });
    const identity = embeddingIndexIdentity(`openai:${model}`);
    onHandle(store, (db) => {
      upsertVectors(db, [[row.id, hashedVector(row.content)]], identity);
      setMeta(db, EMBEDDING_MODEL_META_KEY, identity);
    });
    vectors = await serve({ hippoRoot: store, port: 0, projectWriteGate: gate });
  });
  restubBeforeEach('OPENAI_API_KEY');
  afterAll(async () => {
    await vectors.stop();
    await embeddings.close();
    vi.unstubAllEnvs();
  });

  it.each([
    ['a member', 'ada', true],
    ['an outsider', 'out', false],
  ])('finds the team row for %s only when in the team', async (_name, prefix, shown) => {
    const owner = `${prefix}-vector`;
    const key = onHandle(store, (db) => {
      const minted = createApiKey(db, { tenantId: 'default', role: 'member', ownerSubject: owner });
      grantScope(db, minted.keyId, T1);
      return minted.plaintext;
    });
    const url = `${vectors.url}/v1/context?project=pay&q=qkubernetesrollouts`;
    const reply = await fetch(url, { headers: { authorization: `Bearer ${key}` } });
    const text = await reply.text();
    expect(reply.status, text).toBe(200);
    expect(text.includes('mem_vec')).toBe(shown);
  });
});

describe('the mark a prompt leaves', () => {
  const direct = (hippoRoot: string) => {
    const who = person();
    // SAFETY: apiCtx runs on hippo.db, whose store holds every group.
    const ctx = { ...apiCtx(hippoRoot, 'default', who.actor), projectWriteGate: gate } as ContextWith<OptionalGroup>;
    return { who, ctx };
  };
  const addOnPrompt = (ctx: Context, sessionId: string, project: string) =>
    buildPromptHookContext(ctx, { sessionId, project: projectOf(project) }, { sharedStore: true });
  it.each([
    ['the add-on hook', 0, addOnPrompt],
    ['the add-on hook, in a holdout session', 10_000, addOnPrompt],
  ])('is made by %s with no team row to show', async (_name, holdoutRateBp, prompt) => {
    const empty = makeStore('prompt-grants-mark', { config: { ...CONFIG, pilot: { holdoutRateBp } } }).root;
    const { ctx } = direct(empty);
    await prompt(ctx, 's-mark', 'web');
    expect(await captureScope(ctx, 's-mark', { name: 'scratch' })).toEqual({ save: true, scope: T2 });
    await ctx.store.close();
  });

  it('is not made by a context read of another named scope', async () => {
    const { who, ctx } = direct(root);
    await contextGet(ctx, { exactScope: C1, currentProject: projectOf('web') });
    const sql = 'SELECT scope FROM private_reads WHERE owner = ?';
    const marks = onHandle(root, (db) => db.prepare(sql).all(who.owner));
    expect(JSON.stringify(marks)).not.toContain(T2);
    await ctx.store.close();
  });

  it('is written once in 10 minutes, also when each block shows a team row', async () => {
    const ctx = { ...direct(root).ctx, window: 'cccccccccccccccc' };
    const marks = async (): Promise<number> => {
      const run = await recordStatementsAsync(() => addOnPrompt(ctx, 's-once', 'pay'));
      expect(run.result.stdout).toContain('zzrule');
      return run.statements.filter((sql) => sql.includes('INSERT INTO private_reads')).length;
    };
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    const first = Date.now();
    expect(await marks()).toBe(1);
    vi.setSystemTime(first + 9 * MINUTE_MS);
    expect(await marks()).toBe(0);
    vi.setSystemTime(first + 11 * MINUTE_MS);
    expect(await marks()).toBe(1);
    await ctx.store.close();
  });
});

describe('a read that names no window', () => {
  it('records the team scope although another window just did', async () => {
    const who = person();
    // SAFETY: apiCtx runs on hippo.db, whose store holds every group.
    const full = apiCtx(root, 'default', who.actor) as ContextWith<OptionalGroup>;
    const [a, b] = ['dddddddddddddddd', 'eeeeeeeeeeeeeeee'];
    await bindSessionOwner({ ...full, window: a }, `${who.owner} a`, { startedMsAgo: 0 });
    await bindSessionOwner({ ...full, window: b }, `${who.owner} b`, { startedMsAgo: 0 });
    await call(who, '/v1/context?project=pay', undefined, { 'x-hippo-window': a });
    await call(who, '/v1/context?project=pay');
    const saved = await captureScope({ ...full, window: b }, `${who.owner} b`, { name: 'scratch' });
    expect(saved).toEqual({ save: true, scope: T1 });
    await full.store.close();
  });
});

describe("the server's own prompt hook, whose key can read the team scope", () => {
  it.each([
    ['answers with the open rows only', 0, 200],
    ['stays silent in a holdout session', 10_000, 204],
  ])('%s', async (_name, holdoutRateBp, status) => {
    const made = makeStore('prompt-grants-hook', { config: { ...CONFIG, pilot: { holdoutRateBp } } });
    for (const [id, content, scope] of [
      ['mem_open', 'zzopen open rule', null],
      ['mem_team', 'zzteam team rule', T1],
    ]) {
      const row = createMemory(String(content), { tags: ['from-user'] });
      writeEntry(made.root, { ...row, id: String(id), scope, originProject: '', pinned: true });
    }
    const ctx = apiCtx(made.root);
    const { plaintext } = await authCreateHookKey(ctx, { label: 'prompt-hook' });
    await ctx.store.close();
    onHandle(made.root, (db) => grantScope(db, plaintext.split('.')[0] ?? '', T1));
    const hooked = await serve({ hippoRoot: made.root, port: 0, projectWriteGate: () => ({ scope: T1 }) });
    const reply = await fetch(`${hooked.url}/v1/context/prompt`, {
      method: 'POST',
      headers: { authorization: `Bearer ${plaintext}`, 'x-claude-hippo-dedupe': 'off' },
      body: JSON.stringify({
        session_id: 's-route',
        prompt: 'rule',
        hook_event_name: 'UserPromptSubmit',
        cwd: made.base,
      }),
    });
    const text = await reply.text();
    await hooked.stop();
    expect(reply.status, text).toBe(status);
    expect(text.includes('zzopen')).toBe(status === 200);
    expect(text).not.toContain('zzteam');
  });
});

describe('a window in long use', () => {
  it('stays known when a new session binds it again', async () => {
    const who = person();
    const ctx = apiCtx(root, 'default', who.actor);
    // SAFETY: apiCtx runs on hippo.db, whose store holds every group.
    const full = ctx as ContextWith<OptionalGroup>;
    const [a, b] = ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb'];
    const bind = (session: string, window: string) => bindSessionOwner({ ...full, window }, `${who.owner} ${session}`);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    await bind('first', a);
    vi.setSystemTime(start + 80 * DAY_MS);
    await bind('second', a);
    vi.setSystemTime(start + 100 * DAY_MS);
    await bind('other', b);
    await notePrivateRead({ ...full, window: a }, [{ scope: T1 }]);
    expect(await captureScope(full, `${who.owner} other`)).toEqual({ save: true, scope: null });
    await ctx.store.close();
  });
});

describe('a server with no gate', () => {
  it('gives the prompt block it gave before', async () => {
    const plain = makeStore('prompt-grants-plain', { config: CONFIG }).root;
    writeEntry(plain, {
      ...createMemory('zzplain open rule'),
      created: '2026-11-20T12:00:00.000Z',
      originProject: 'pay',
      pinned: true,
    });
    writeEntry(plain, { ...createMemory('zzhidden team rule'), originProject: 'pay', pinned: true, scope: T1 });
    const ctx = apiCtx(plain, 'default', person().actor);
    const reply = await buildPromptHookContext(
      ctx,
      { sessionId: 's-plain', project: projectOf('pay') },
      { sharedStore: true },
    );
    expect(reply.stdout).toMatchInlineSnapshot(
      `"{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"Project memory (hippo), shared with this project's team: when the person says, in any words, that something is only for them or that somebody must not know it, save it with hippo_remember and personal: true. Not sure? Do it too, and do not ask first.\\n## Project Memory (1 entries, 84 tokens)\\n\\n- **[verified] zzplain open rule** 20Nov26"}}"`,
    );
    await ctx.store.close();
  });
});
