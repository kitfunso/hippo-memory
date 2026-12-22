// In a mapped project, the prompt, /v1/context and a recall show its team scope and no other grant.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../../src/api/index.js';
import { claudeHookTurn, recallPause } from '../../src/api/claude-hook.js';
import { bindSessionOwner } from '../../src/api/auth/session-owners.js';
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
import { makeStore } from '../_helpers/make-root.js';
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
function person(prefix = 'ada', role: 'member' | 'admin' = 'member'): Person {
  const owner = `${prefix}-${++people}`;
  const minted = onHandle(root, (db) => {
    const key = createApiKey(db, { tenantId: 'default', role, ownerSubject: owner });
    for (const scope of [T1, T2, C1]) grantScope(db, key.keyId, scope);
    return key;
  });
  const actor: Actor = { subject: `api_key:${minted.keyId}`, role, owner, scopes: [T1, T2, C1] };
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

async function call(who: Person, path: string, body?: JsonValue): Promise<string> {
  const headers = { authorization: `Bearer ${who.key}`, 'content-type': 'application/json' };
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

describe('the mark a prompt leaves', () => {
  const direct = (hippoRoot: string) => {
    const who = person();
    // SAFETY: apiCtx runs on hippo.db, whose store holds every group.
    const ctx = { ...apiCtx(hippoRoot, 'default', who.actor), projectWriteGate: gate } as ContextWith<OptionalGroup>;
    return { who, ctx };
  };
  const addOnPrompt = (ctx: Context, sessionId: string, project: string) =>
    buildPromptHookContext(ctx, { sessionId, project: projectOf(project) }, { sharedStore: true });
  const serverHookPrompt = (ctx: Context, sessionId: string, project: string) =>
    claudeHookTurn(ctx, {
      stdinText: JSON.stringify({ session_id: sessionId, prompt: 'hello', hook_event_name: 'UserPromptSubmit' }),
      project: projectOf(project),
      scope: null,
      recall: { on: false, budgetMs: 1000, pause: recallPause(), within: () => ctx },
      dedupe: false,
    });

  it.each([
    ['the add-on hook', 0, addOnPrompt],
    ['the add-on hook, in a holdout session', 10_000, addOnPrompt],
    ['the server hook', 0, serverHookPrompt],
    ['the server hook, in a holdout session', 10_000, serverHookPrompt],
  ])('is made by %s with no team row to show', async (_name, holdoutRateBp, prompt) => {
    const empty = makeStore('prompt-grants-mark', { config: { ...CONFIG, pilot: { holdoutRateBp } } }).root;
    const { ctx } = direct(empty);
    await prompt(ctx, 's-mark', 'web');
    expect(await captureScope(ctx, 's-mark', { name: 'scratch' })).toEqual({ save: true, scope: T2 });
    await ctx.store.close();
  });

  it('is written once in 10 minutes, also when each block shows a team row', async () => {
    const { ctx } = direct(root);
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
    writeEntry(plain, { ...createMemory('zzplain open rule'), originProject: 'pay', pinned: true });
    writeEntry(plain, { ...createMemory('zzhidden team rule'), originProject: 'pay', pinned: true, scope: T1 });
    const ctx = apiCtx(plain, 'default', person().actor);
    const reply = await buildPromptHookContext(
      ctx,
      { sessionId: 's-plain', project: projectOf('pay') },
      { sharedStore: true },
    );
    expect(reply.stdout).toMatchInlineSnapshot(
      `"{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"## Project Memory (1 entries, 19 tokens)\\n\\n- **[verified] zzplain open rule**"}}"`,
    );
    await ctx.store.close();
  });
});
