// A restricted read counts for the client window that showed it, and an automatic note also takes its project's scope.
import { request } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Actor } from '../../src/api/index.js';
import { bindSessionOwner } from '../../src/api/auth/session-owners.js';
import { captureScope, notePrivateRead, recentPrivateReads } from '../../src/api/private-reads.js';
import { admitProjectWrite } from '../../src/api/project-write-gate.js';
import type { ContextWith, EntryContext } from '../../src/api/types.js';
import { ForbiddenError } from '../../src/base/errors/api-errors.js';
import type { OptionalGroup } from '../../src/base/ports/store.js';
import type { JsonObject, JsonValue } from '../../src/base/util/json.js';
import { MAX_ID_LEN } from '../../src/base/util/limits.js';
import { DAY_MS } from '../../src/base/util/time.js';
import { WINDOW_READS_MIN_BINARY } from '../../src/base/util/version.js';
import { serve, type AddonRoute, type ProjectWriteGate, type ServerHandle } from '../../src/server.js';
import { createApiKey, grantScope } from '../../src/store/sqlite/keys/auth.js';
import { saveCompactionItemsForCaller } from '../../src/surface/capture/compaction-items-caller.js';
import { captureFailureForCaller } from '../../src/surface/capture/failure-caller.js';
import { preCompactForCaller } from '../../src/surface/capture/pre-compact-caller.js';
import { sessionEndHandoffForCaller } from '../../src/surface/capture/session-end-caller.js';
import { captureSessionTexts } from '../../src/surface/capture/session-texts.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { recordStatementsAsync } from '../_helpers/count-statements.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeStore } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { onHandle } from '../_helpers/test-session.js';

const T1 = 'team:private:pay';
const T2 = 'team:private:web';
const C1 = 'slack:private:c1';
const A = 'aaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbb';
const WITHHELD = 'withheld';
const STATE = { task: 'Ship the ledger lock', summary: 'Wrote the row lock tests', next_step: 'Replay the day' };

interface Person {
  readonly owner: string;
  readonly key: string;
  readonly actor: Actor;
}
type Headers = Readonly<Record<string, string | string[]>>;
interface Reply {
  readonly status: number;
  readonly text: string;
}

let root: string;
let server: ServerHandle;
let people = 0;
let notes = 0;
let mapped = new Map<string, string>();
const mapTeams = (): void => {
  mapped = new Map([
    ['pay', T1],
    ['web', T2],
  ]);
};

/** `pay` and `web` are team projects, `locked` is refused, any other project is unmapped. */
const gate: ProjectWriteGate = ({ project }) => {
  if (project === 'locked') return 'not your team';
  const scope = project === null ? undefined : mapped.get(project);
  return scope === undefined ? null : { scope };
};

// SAFETY: serve() runs add-on routes on hippo.db, whose store holds every group.
const full = (ctx: EntryContext) => ctx as EntryContext<ContextWith<OptionalGroup>>;
const projectOf = (body: Readonly<Record<string, JsonValue>>) => {
  const name = String(body.project);
  return { name, legacyName: name, aliases: [] };
};
const json = <T>(value: T): JsonValue => JSON.parse(JSON.stringify(value));
const callerOf = (body: Readonly<Record<string, JsonValue>>) => ({
  sessionId: String(body.session),
  project: projectOf(body),
});

const ROUTES: readonly AddonRoute[] = [
  {
    path: '/v1/t/bind',
    handler: async ({ ctx, body }) => {
      await bindSessionOwner(full(ctx), String(body.session));
      return null;
    },
  },
  {
    path: '/v1/t/show',
    handler: async ({ ctx, body }) => {
      await notePrivateRead(ctx, [{ scope: String(body.scope) }]);
      return null;
    },
  },
  {
    path: '/v1/t/texts',
    handler: async ({ ctx, body }) =>
      json(await captureSessionTexts(full(ctx), { ...callerOf(body), texts: [String(body.text)] })),
  },
  {
    path: '/v1/t/items',
    handler: async ({ ctx, body }) => {
      const items = body.text === undefined ? [] : [String(body.text)];
      const req = { ...callerOf(body), trigger: 'auto', items, requestId: `items-${String(body.session)}` };
      return json(await saveCompactionItemsForCaller(full(ctx), req));
    },
  },
  {
    path: '/v1/t/failure',
    handler: async ({ ctx, body }) => {
      const failure = { tool: 'Bash', skip: null, rule: null, detailHash: null, text: String(body.text) };
      const req = { ...callerOf(body), ...failure, requestId: `failure-${String(body.session)}` };
      return json(await captureFailureForCaller(full(ctx), req));
    },
  },
  {
    path: '/v1/t/pre-compact',
    handler: async ({ ctx, body }) => {
      const req = { ...callerOf(body), trigger: 'auto', workingState: STATE };
      return json(await preCompactForCaller(full(ctx), req));
    },
  },
  {
    path: '/v1/t/end',
    handler: async ({ ctx, body }) => {
      const workingState = body.stateless === true ? null : STATE;
      const req = { ...callerOf(body), workingState, evidence: null };
      return json(await sessionEndHandoffForCaller(full(ctx), req));
    },
  },
];

beforeAll(async () => {
  const made = makeStore('window-reads', { config: { embeddings: { enabled: false }, sharedStore: true } });
  root = made.root;
  writeEntry(root, { ...createMemory('zzprivate ledger note'), id: 'mem_c1', originProject: '', scope: C1 });
  mapTeams();
  server = await serve({
    hippoRoot: root,
    port: 0,
    projectWriteGate: gate,
    routes: ROUTES,
    rateLimits: { perAddress: 'off', perCaller: 'off' },
  });
});
afterAll(() => server.stop());
afterEach(() => {
  vi.useRealTimers();
  mapTeams();
});

/** A new member with every grant, so no record of an earlier test counts for them. */
function person(): Person {
  const owner = `ada-${++people}`;
  const minted = onHandle(root, (db) => {
    const key = createApiKey(db, { tenantId: 'default', role: 'member', ownerSubject: owner });
    for (const scope of [T1, T2, C1]) grantScope(db, key.keyId, scope);
    return key;
  });
  const actor: Actor = { subject: `api_key:${minted.keyId}`, role: 'member', owner, scopes: [T1, T2, C1] };
  return { owner, key: minted.plaintext, actor };
}

/** node:http, since fetch joins a repeated header into one line. */
function send(who: Person, path: string, body: JsonValue, headers: Headers = {}): Promise<Reply> {
  const all = { authorization: `Bearer ${who.key}`, 'content-type': 'application/json', ...headers };
  return new Promise((resolve, reject) => {
    const req = request(`${server.url}${path}`, { method: 'POST', headers: all }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

async function ok(who: Person, path: string, body: JsonObject, headers?: Headers): Promise<JsonObject> {
  const reply = await send(who, path, body, headers);
  expect(reply.status, reply.text).toBe(200);
  // SAFETY: the routes used here answer a JSON object or null.
  return (JSON.parse(reply.text) ?? {}) as JsonObject;
}

const inWindow = (window: string | string[]) => ({ 'x-hippo-window': window });
const bySession = (session: string) => ({ 'x-hippo-session': encodeURIComponent(session) });
const bind = (who: Person, session: string, headers?: Headers) => ok(who, '/v1/t/bind', { session }, headers);
const show = (who: Person, scope: string, headers?: Headers) => ok(who, '/v1/t/show', { scope }, headers);

const savedScope = (word: string): string | null => {
  const rows = loadAllEntries(root, 'default').filter((row) => row.content.includes(word));
  expect(rows.map((row) => row.content)).toHaveLength(1);
  return rows[0]?.scope ?? null;
};

/** Where the session's own capture lands: a scope, null for an open note, or WITHHELD. */
async function capture(who: Person, session: string, project: string): Promise<string | null> {
  const word = `note${++notes}z`;
  const text = `We decided to lock the ${word} row before closeLedger runs.`;
  const result = await ok(who, '/v1/t/texts', { session, project, text });
  if (result.withheld === true) return WITHHELD;
  expect(result).toMatchObject({ captured: 1 });
  return savedScope(word);
}

/** One person with a session open in window A and another in window B. */
async function twoWindows(suffix = 'a') {
  const ada = person();
  const a = `${ada.owner} ${suffix}`;
  const b = `${ada.owner} b`;
  await bind(ada, a, inWindow(A));
  await bind(ada, b, inWindow(B));
  return { ada, a, b };
}

async function tool(who: Person, name: string, args: JsonObject, window: string) {
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
  const reply = await send(who, '/mcp', call, { ...inWindow(window), 'x-hippo-project': 'scratch' });
  // SAFETY: a tools/call reply holds one text part and an optional isError mark.
  const { result } = JSON.parse(reply.text) as { result: { content: { text: string }[]; isError?: boolean } };
  return { text: result.content[0]?.text ?? '', isError: result.isError === true };
}

const floorOf = (): string =>
  onHandle(root, (db) => String(db.prepare("SELECT value FROM meta WHERE key = 'min_compatible_binary'").get()?.value));
const setFloor = (version: string): void =>
  onHandle(root, (db) => {
    db.prepare("UPDATE meta SET value = ? WHERE key = 'min_compatible_binary'").run(version);
  });
const rowsUnder = (who: Person): string[] =>
  onHandle(root, (db) => {
    const sql = 'SELECT owner, scope FROM private_reads WHERE owner = ? OR owner LIKE ? ORDER BY owner, scope';
    // SAFETY: both columns are TEXT NOT NULL.
    const rows = db.prepare(sql).all(who.owner, `${who.owner}\n%`) as { owner: string; scope: string }[];
    return rows.map((row) => `${row.owner.slice(who.owner.length).replaceAll('\n', '/')} ${row.scope}`);
  });

describe('a read in a named window', () => {
  it("saves each window's note in the scope of its own reads and project", async () => {
    const { ada, a, b } = await twoWindows();
    await show(ada, T1, inWindow(A));
    await show(ada, T2, inWindow(B));
    expect(await capture(ada, a, 'pay')).toBe(T1);
    expect(await capture(ada, b, 'web')).toBe(T2);
  });

  it('leaves the other window open when its project is unmapped', async () => {
    const { ada, a, b } = await twoWindows();
    await show(ada, T1, inWindow(A));
    expect(await capture(ada, a, 'pay')).toBe(T1);
    expect(await capture(ada, b, 'scratch')).toBeNull();
  });

  it('keeps the read scope in an unmapped project, and saves nothing under another team', async () => {
    const { ada, a } = await twoWindows();
    await show(ada, T1, inWindow(A));
    expect(await capture(ada, a, 'scratch')).toBe(T1);
    expect(await capture(ada, a, 'web')).toBe(WITHHELD);
  });

  it('keeps the read scope when the gate stops naming one', async () => {
    const { ada, a } = await twoWindows();
    await show(ada, T1, inWindow(A));
    mapped.delete('pay');
    expect(await capture(ada, a, 'pay')).toBe(T1);
  });

  it('counts an MCP recall and the question of hippo_remember for that window alone', async () => {
    const { ada, a, b } = await twoWindows();
    const recalled = await tool(ada, 'hippo_recall', { query: 'ledger', scope: C1 }, A);
    expect(recalled.text).toContain('zzprivate');
    expect(await capture(ada, a, 'pay')).toBe(WITHHELD);
    expect(await capture(ada, b, 'pay')).toBe(T1);
    const elsewhere = await tool(ada, 'hippo_remember', { text: 'ledger day closes at noon' }, B);
    expect(elsewhere.isError, elsewhere.text).toBe(false);
    const here = await tool(ada, 'hippo_remember', { text: 'ledger day opens at nine' }, A);
    expect(here.text).toContain(`restricted notes in ${C1}`);
  });

  it.each([
    ['no header', {}, true],
    ['an unknown window', inWindow('cccccccccccccccc'), false],
    ['a value that is not 16 hex', inWindow(`${A}0`), true],
    ['two window headers', inWindow([A, B]), true],
  ])('counts a read with %s for both windows', async (_name, headers, binds) => {
    const { ada, a, b } = await twoWindows();
    // A bound bad value would become a window that a read could be filed under.
    if (binds) await bind(ada, `${ada.owner} x`, headers);
    await show(ada, T1, headers);
    expect(await capture(ada, a, 'scratch')).toBe(T1);
    expect(await capture(ada, b, 'scratch')).toBe(T1);
  });

  it('counts each window for a session with none, and both for a session that ran in two', async () => {
    const { ada, a } = await twoWindows();
    const none = `${ada.owner} none`;
    const both = `${ada.owner} both`;
    await bind(ada, none);
    await bind(ada, both, inWindow(A));
    await bind(ada, both, inWindow(B));
    await show(ada, T1, inWindow(A));
    expect(await capture(ada, none, 'scratch')).toBe(T1);
    expect(await capture(ada, both, 'scratch')).toBe(T1);
    await show(ada, T2, inWindow(B));
    expect(await capture(ada, none, 'scratch')).toBe(WITHHELD);
    expect(await capture(ada, both, 'scratch')).toBe(WITHHELD);
    expect(await capture(ada, a, 'scratch')).toBe(T1);
  });

  it('keeps each person apart, and ties no window to a session that another person holds', async () => {
    const { ada, a } = await twoWindows();
    const grace = person();
    const g = `${grace.owner} a`;
    await show(ada, T1, inWindow(A));
    await bind(grace, g, inWindow(A));
    expect(await capture(grace, g, 'scratch')).toBeNull();
    await show(grace, T2, inWindow(A));
    expect(await capture(ada, a, 'scratch')).toBe(T1);
    expect((await send(grace, '/v1/t/bind', { session: a }, inWindow(B))).status).toBe(409);
    expect(rowsUnder(grace)).toEqual([`/session/${g} ${A}`, `/window/${A} ${T2}`, `/windows ${A}`]);
  });
});

describe('a read named by session id', () => {
  it("is filed under that session's window, unless the request names a window", async () => {
    const { ada, a, b } = await twoWindows('séance a');
    await show(ada, T1, bySession(`  ${a}  `));
    expect(await capture(ada, a, 'scratch')).toBe(T1);
    expect(await capture(ada, b, 'scratch')).toBeNull();
    await show(ada, T2, { ...inWindow(B), ...bySession(a) });
    expect(await capture(ada, a, 'scratch')).toBe(T1);
    expect(await capture(ada, b, 'scratch')).toBe(T2);
  });

  // Each bad value is also bound in window A, so a server that took it would file the read there.
  it.each([
    ['an unknown session', () => bySession('never-bound'), undefined],
    ['a line feed', (owner: string) => bySession(`${owner}\nx`), (owner: string) => `${owner}\nx`],
    ['an id over the length cap', () => bySession('q'.repeat(MAX_ID_LEN + 1)), () => 'q'.repeat(MAX_ID_LEN + 1)],
    ['a bad percent escape', () => ({ 'x-hippo-session': '%zz' }), () => '%zz'],
    ['two values', (owner: string) => ({ 'x-hippo-session': [`${owner}-y`, `${owner}-y`] }), (o: string) => `${o}-y`],
  ])('counts for both windows with %s', async (_name, headers, bound) => {
    const { ada, a, b } = await twoWindows();
    if (bound) await bind(ada, bound(ada.owner), inWindow(A));
    await show(ada, T1, headers(ada.owner));
    expect(await capture(ada, a, 'scratch')).toBe(T1);
    expect(await capture(ada, b, 'scratch')).toBe(T1);
  });

  it('is filed in each window the session ran in', async () => {
    const { ada, a, b } = await twoWindows();
    const both = `${ada.owner} both`;
    await bind(ada, both, inWindow(A));
    await bind(ada, both, inWindow(B));
    await show(ada, T1, bySession(both));
    expect(await capture(ada, a, 'scratch')).toBe(T1);
    expect(await capture(ada, b, 'scratch')).toBe(T1);
  });

  it("counts for both windows with another person's session", async () => {
    const { ada, a, b } = await twoWindows();
    const grace = person();
    await bind(grace, `${grace.owner} a`, inWindow(A));
    await show(ada, T1, bySession(`${grace.owner} a`));
    expect(await capture(ada, a, 'scratch')).toBe(T1);
    expect(await capture(ada, b, 'scratch')).toBe(T1);
  });
});

describe('the automatic captures and the write gate', () => {
  const scopeIn = (table: 'task_snapshots' | 'session_handoffs', session: string): string =>
    onHandle(root, (db) => String(db.prepare(`SELECT scope FROM ${table} WHERE session_id = ?`).get(session)?.scope));

  it('lands items, snapshots and handoffs in the scope the gate names, and saves no failed call', async () => {
    const ada = person();
    const at = (name: string) => ({ session: `${ada.owner} ${name}`, project: 'pay' });
    const item = 'The zzitem export takes the row lock before closeLedger posts.';
    expect(await ok(ada, '/v1/t/items', { ...at('items'), text: item })).toEqual({ written: 1 });
    const lesson = 'Bash: npm run build failed: src/zzlesson.ts(1,1): error TS2304: Cannot find name lock';
    expect(await ok(ada, '/v1/t/failure', { ...at('failure'), text: lesson })).toEqual({ outcome: 'stored' });
    await ok(ada, '/v1/t/pre-compact', at('compact'));
    expect(await ok(ada, '/v1/t/end', at('end'))).toMatchObject({ handoffWritten: true });
    expect(savedScope('zzitem')).toBe(T1);
    expect(loadAllEntries(root, 'default').filter((row) => row.content.includes('zzlesson'))).toEqual([]);
    expect(scopeIn('task_snapshots', at('compact').session)).toBe(T1);
    expect(scopeIn('session_handoffs', at('end').session)).toBe(T1);
  });

  it('says withheld only when there was something to save', async () => {
    const ada = person();
    await show(ada, T2);
    const at = (name: string) => ({ session: `${ada.owner} ${name}`, project: 'pay' });
    const text = 'The zzheld export takes the row lock before closeLedger posts.';
    expect(await ok(ada, '/v1/t/items', { ...at('items'), text })).toEqual({ written: 0, withheld: true });
    expect(await ok(ada, '/v1/t/items', at('empty'))).toEqual({ written: 0 });
    expect(await ok(ada, '/v1/t/end', at('end'))).toMatchObject({ handoffWritten: false, withheld: true });
    const stateless = await ok(ada, '/v1/t/end', { ...at('stateless'), stateless: true });
    expect([stateless.handoffWritten, stateless.withheld]).toEqual([false, undefined]);
  });

  it("answers the gate's refusal from each capture, pre-compact too", async () => {
    const ada = person();
    const paths = ['texts', 'items', 'failure', 'pre-compact', 'end'];
    const statuses: number[] = [];
    for (const path of paths) {
      const text = 'We decided to lock the ledger row before closeLedger runs.';
      const body = { session: `${ada.owner} ${path}`, project: 'locked', text };
      statuses.push((await send(ada, `/v1/t/${path}`, body)).status);
    }
    expect(statuses).toEqual(paths.map(() => 403));
    const logged = "SELECT id FROM failure_log WHERE origin_project = 'locked'";
    expect(onHandle(root, (db) => db.prepare(logged).all())).toEqual([]);
  });

  it('asks no gate for captureScope with two arguments', async () => {
    const asked: (string | null)[] = [];
    const refuse: ProjectWriteGate = ({ project }) => {
      asked.push(project);
      return 'no';
    };
    const ctx = { ...apiCtx(root, 'default', person().actor), projectWriteGate: refuse };
    expect(await captureScope(ctx, 's-two')).toEqual({ save: true, scope: null });
    expect(asked).toEqual([]);
    await expect(captureScope(ctx, 's-two', null)).rejects.toThrow(ForbiddenError);
    await ctx.store.close();
  });

  it("gives the gate its own copy of the project's aliases", async () => {
    const aliases = ['old-name'];
    const meddle: ProjectWriteGate = (call) => {
      // SAFETY: a JS gate is not held to the readonly type, and this one writes to what it was given.
      (call.aliases as string[]).push('another');
      return null;
    };
    const ctx = { tenantId: 'default', actor: person().actor, projectWriteGate: meddle };
    await admitProjectWrite(ctx, { name: 'pay', aliases });
    expect(aliases).toEqual(['old-name']);
  });
});

describe('the window rows', () => {
  const writes = (statements: readonly string[]): string[] =>
    statements.filter((sql) => /^\s*(INSERT|UPDATE|DELETE|REPLACE|BEGIN IMMEDIATE|SAVEPOINT)/i.test(sql));

  it('writes nothing on a second prompt in the same window', async () => {
    const ada = person();
    const ctx = apiCtx(root, 'default', ada.actor);
    const prompt = (window: string) => () => bindSessionOwner({ ...ctx, window }, `${ada.owner} a`);
    await prompt(A)();
    const again = await recordStatementsAsync(prompt(A));
    expect(writes(again.statements)).toEqual([]);
    const moved = await recordStatementsAsync(prompt(B));
    expect(writes(moved.statements)).toContainEqual(expect.stringContaining('private_reads'));
    await ctx.store.close();
  });

  it('answers each scope once, by time for one window or for all', async () => {
    const { ada } = await twoWindows();
    await show(ada, T1);
    await show(ada, T1, inWindow(A));
    await show(ada, T2, inWindow(B));
    const ctx = apiCtx(root, 'default', ada.actor);
    expect((await recentPrivateReads(ctx, 0)).scopes).toEqual([T1, T2]);
    expect((await recentPrivateReads({ ...ctx, window: A }, 0)).scopes).toEqual([T1]);
    const inSession = await ctx.store.sessions.privateReadsOf?.('default', ada.owner, { sessionId: 'none' });
    expect(inSession).toEqual([T1, T2]);
    await ctx.store.close();
  });

  it('counts the reads of the window a capture names, though the session never bound it', async () => {
    const ada = person();
    const ctx = apiCtx(root, 'default', ada.actor);
    const session = `${ada.owner} a`;
    await bindSessionOwner({ ...ctx, window: A }, session);
    await bindSessionOwner({ ...ctx, window: B }, `${ada.owner} b`);
    await notePrivateRead({ ...ctx, window: B }, [{ scope: T1 }]);
    expect(await captureScope(ctx, session)).toEqual({ save: true, scope: null });
    expect(await captureScope({ ...ctx, window: B }, session)).toEqual({ save: true, scope: T1 });
    await ctx.store.close();
  });

  it('searches the rows of one person, by tenant and owner', async () => {
    const ada = person();
    const ctx = apiCtx(root, 'default', ada.actor);
    const read = (query: { sessionId: string } | { since: string }) => () =>
      ctx.store.sessions.privateReadsOf!('default', ada.owner, query);
    for (const query of [{ sessionId: 's' }, { since: '' }]) {
      const { reads } = await recordStatementsAsync(read(query));
      const ran = reads.find(({ sql }) => sql.includes('SELECT DISTINCT scope FROM private_reads'));
      // SAFETY: EXPLAIN QUERY PLAN answers one row per step, its text in `detail`.
      const plan = onHandle(root, (db) => db.prepare(`EXPLAIN QUERY PLAN ${ran?.sql}`).all(...(ran?.params ?? []))) as {
        detail: string;
      }[];
      const searches = plan.map((step) => step.detail).filter((detail) => /private_reads/.test(detail));
      expect(searches.length).toBeGreaterThan(0);
      for (const detail of searches) expect(detail).toMatch(/tenant_id=\? AND owner/);
    }
    await ctx.store.close();
  });

  it('gives an owner that holds a line feed no window', async () => {
    const ada = person();
    const owner = `${ada.owner}\nx`;
    const ctx = apiCtx(root, 'default', { ...ada.actor, owner });
    await bindSessionOwner({ ...ctx, window: A }, `${ada.owner} a`);
    await bindSessionOwner({ ...ctx, window: B }, `${ada.owner} b`);
    await notePrivateRead({ ...ctx, window: A }, [{ scope: T1 }]);
    expect(await captureScope(ctx, `${ada.owner} b`)).toEqual({ save: true, scope: T1 });
    expect(rowsUnder({ ...ada, owner })).toEqual([` ${T1}`]);
    await ctx.store.close();
  });

  it('raises the store floor with a window row, and not with a read in no window', async () => {
    const ada = person();
    setFloor('3.30.0');
    await show(ada, T1);
    expect(floorOf()).toBe('3.30.0');
    await bind(ada, `${ada.owner} a`, inWindow(A));
    expect(floorOf()).toBe(WINDOW_READS_MIN_BINARY);
    setFloor('3.30.0');
    await show(ada, T1, inWindow(A));
    expect(floorOf()).toBe(WINDOW_READS_MIN_BINARY);
  });

  it('drops window rows older than 90 days at the next first link, and keeps the others', async () => {
    const { ada } = await twoWindows();
    await show(ada, T1, inWindow(A));
    await show(ada, T2);
    expect(rowsUnder(ada)).toHaveLength(6);
    // In this process, so the fake clock stamps the row and the API key does not expire under it.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 91 * DAY_MS });
    const late = `${ada.owner} late`;
    const ctx = apiCtx(root, 'default', ada.actor);
    await bindSessionOwner({ ...ctx, window: 'dddddddddddddddd' }, late);
    await ctx.store.close();
    expect(rowsUnder(ada)).toEqual([` ${T2}`, `/session/${late} dddddddddddddddd`, '/windows dddddddddddddddd']);
  });
});
