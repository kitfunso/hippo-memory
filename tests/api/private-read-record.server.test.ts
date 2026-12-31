// A shared store records, for each person, the restricted scopes that a read showed them, before the answer leaves.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import type { Actor } from '../../src/api/index.js';
import { authCreateHookKey } from '../../src/api/auth/hook-key.js';
import { contextGet } from '../../src/api/context/context.js';
import { retrieve, retrieveRanking } from '../../src/api/recall/recall.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { serve, type ServerHandle } from '../../src/server.js';
import { createApiKey, grantScope } from '../../src/store/sqlite/keys/auth.js';
import { TOOLS } from '../../src/surface/mcp/tools.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeStore } from '../_helpers/make-root.js';
import { appendSessionEvent, saveActiveTaskSnapshot, saveSessionHandoff, writeEntry } from '../_helpers/root-forms.js';
import { onHandle } from '../_helpers/test-session.js';
import { V1_ROWS } from '../_helpers/v1-route-rows.js';

const PROJECT = 'walk';
const piece = (name: string) => ({ scope: `slack:private:c-${name}`, text: `zz${name}text` });
// The four pieces one answer can carry, each in its own scope; the rest are one per case.
const ROW = piece('row');
const SNAP = piece('snap');
const HAND = piece('hand');
const EVENT = piece('event');
const TAIL = piece('tail');
const SUM = piece('sum');
const PIN = piece('pin');
const KEPT = piece('kept');
const CUT = piece('cut');
const PRIVATE = [ROW, SNAP, HAND, EVENT, TAIL, SUM, PIN, KEPT, CUT];
const CONTINUITY = [ROW, SNAP, HAND, EVENT].map((p) => p.scope);
const OPEN_PIN = 'always run the lint first';

interface Person {
  readonly owner: string;
  readonly key: string;
}
interface Reply {
  readonly ok: boolean;
  readonly status: number;
  readonly text: string;
}
interface Store {
  readonly base: string;
  readonly root: string;
  readonly server: ServerHandle;
}
type Read = (s: Store, who: Person) => Promise<Reply>;

function row(root: string, id: string, content: string, fields: Partial<MemoryEntry> = {}): void {
  writeEntry(root, { ...createMemory(content), id, originProject: '', ...fields });
}

function seed(root: string): void {
  row(root, 'mem_row', `${ROW.text} ledger lock`, { scope: ROW.scope });
  row(root, 'mem_raw', `${ROW.text} ledger raw note`, { scope: ROW.scope, kind: 'raw', sourceSessionId: 'raw-s' });
  row(root, 'sum_drill', `${ROW.text} rollup`, { scope: ROW.scope, dagLevel: 2 });
  row(root, 'mem_child', `${ROW.text} child`, { scope: ROW.scope, dagLevel: 1, dagParentId: 'sum_drill' });
  row(root, 'mem_open', OPEN_PIN, { pinned: true });
  row(root, 'mem_tail', `${TAIL.text} just said`, { scope: TAIL.scope, kind: 'raw', sourceSessionId: 'tail-s' });
  // Enough open children to overflow the MCP tool's own limit of 50; the private summary matches no query word.
  row(root, 'sum_quartz', `${SUM.text} rollup`, { scope: SUM.scope, dagLevel: 2 });
  for (let i = 0; i < 52; i++) {
    row(root, `mem_quartz_${i}`, `quartz batch item ${i}`, { dagLevel: 1, dagParentId: 'sum_quartz' });
  }
  row(root, 'mem_pin', `${PIN.text} pinned`, { scope: PIN.scope, pinned: true });
  row(root, 'sum_two', `${SUM.text} two scopes`, { scope: SUM.scope, dagLevel: 2 });
  for (const [day, p] of [KEPT, CUT].entries()) {
    const fields = {
      scope: p.scope,
      dagLevel: 1,
      dagParentId: 'sum_two',
      created: `2026-01-0${day + 1}T00:00:00.000Z`,
    };
    row(root, `mem_two_${day}`, `${p.text} drill child`, fields);
  }
  row(root, 'mem_kept', `${KEPT.text} marmot burrow`, { scope: KEPT.scope });
  row(root, 'mem_cut', `${CUT.text} marmot seen once near the far gate`, { scope: CUT.scope });
}

async function start(config: { readonly sharedStore?: boolean }): Promise<Store> {
  const { base, root } = makeStore('private-read-record', { config: { embeddings: { enabled: false }, ...config } });
  seed(root);
  const server = await serve({ hippoRoot: root, port: 0, rateLimits: { perAddress: 'off', perCaller: 'off' } });
  return { base, root, server };
}

let people = 0;

function grantAll(root: string, keyId: string): void {
  onHandle(root, (db) => PRIVATE.forEach((p) => grantScope(db, keyId, p.scope)));
}

/** A new member with every grant and their own task state, so no record of an earlier call can help. */
async function newPerson({ root }: Store): Promise<Person> {
  const owner = `person-${++people}`;
  const minted = onHandle(root, (db) => createApiKey(db, { tenantId: 'default', role: 'member', ownerSubject: owner }));
  grantAll(root, minted.keyId);
  const key = { owner, project: [PROJECT] };
  const sessionId = `s-${owner}`;
  const snapshot = { task: 'walk', summary: SNAP.text, nextStep: 'go', sessionId, scope: SNAP.scope };
  saveActiveTaskSnapshot(root, 'default', snapshot, key);
  saveSessionHandoff(root, 'default', { version: 1, sessionId, summary: HAND.text, scope: HAND.scope }, key);
  await appendSessionEvent(root, 'default', { sessionId, eventType: 'note', content: EVENT.text, scope: EVENT.scope });
  return { owner, key: minted.plaintext };
}

async function newHookCaller({ root }: Store): Promise<Person> {
  const ctx = apiCtx(root);
  const { plaintext } = await authCreateHookKey(ctx, { label: 'prompt-hook' });
  await ctx.store.close();
  const keyId = plaintext.split('.')[0] ?? '';
  grantAll(root, keyId);
  return { owner: `api_key:${keyId}`, key: plaintext };
}

const recorded = ({ root }: Store, who: Person): string[] =>
  onHandle(root, (db) => {
    const rows = db.prepare('SELECT scope FROM private_reads WHERE owner = ? ORDER BY scope').all(who.owner);
    // SAFETY: the SELECT names one TEXT column that is NOT NULL.
    return (rows as { scope: string }[]).map((r) => r.scope);
  });

const shownIn = (text: string): string[] =>
  PRIVATE.filter((p) => text.includes(p.text))
    .map((p) => p.scope)
    .sort();

async function send({ server }: Store, who: Person, path: string, init: RequestInit = {}): Promise<Reply> {
  const headers = { authorization: `Bearer ${who.key}`, 'content-type': 'application/json', ...init.headers };
  const res = await fetch(`${server.url}${path}`, { ...init, headers });
  return { ok: res.ok, status: res.status, text: await res.text() };
}

const get =
  (path: string): Read =>
  (s, who) =>
    send(s, who, path);

const tool =
  (name: string, args: Readonly<Record<string, string | number | boolean>>): Read =>
  async (s, who) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const reply = await send(s, who, '/mcp', { method: 'POST', headers: { 'x-hippo-project': PROJECT }, body });
    // SAFETY: a JSON-RPC reply, read only for its error marks.
    const rpc = JSON.parse(reply.text) as { error?: object; result?: { isError?: boolean } };
    return { ...reply, ok: reply.ok && !rpc.error && !rpc.result?.isError };
  };

const prompt =
  (scope: string): Read =>
  (s, who) =>
    send(s, who, '/v1/context/prompt', {
      method: 'POST',
      headers: { 'x-hippo-scope': scope, 'x-claude-hippo-dedupe': 'off' },
      body: JSON.stringify({
        session_id: 's-hook',
        prompt: 'ledger',
        hook_event_name: 'UserPromptSubmit',
        cwd: s.base,
      }),
    });

interface Call {
  /** The one continuity scope the request names; no other restricted piece may come back. */
  readonly scope?: string;
  readonly read: Read;
}
const each = (read: (scope: string) => Read): Call[] => CONTINUITY.map((scope) => ({ scope, read: read(scope) }));
const rowScope = `scope=${ROW.scope}`;

const ROUTE_READS = {
  'GET /v1/memories': each((scope) => get(`/v1/memories?q=ledger&include_continuity=1&scope=${scope}`)),
  'GET /v1/context': each((scope) => get(`/v1/context?project=${PROJECT}&scope=${scope}`)),
  'POST /v1/context/prompt': each(prompt),
  'GET /v1/sessions/:id/assemble': [{ read: get(`/v1/sessions/raw-s/assemble?${rowScope}`) }],
  'GET /v1/recall/drill/:id': [{ read: get('/v1/recall/drill/sum_drill') }],
  'GET /v1/memories/:id': [{ read: get('/v1/memories/mem_row') }],
} satisfies Record<string, readonly Call[]>;
/** Its reply holds the text that it removes. */
const forgetOwn: Read = (s, who) => {
  row(s.root, 'mem_own', `${ROW.text} to forget`, { scope: ROW.scope, owner: who.owner });
  return tool('hippo_forget', { id: 'mem_own' })(s, who);
};
const TOOL_READS = {
  hippo_recall: each((scope) => tool('hippo_recall', { query: 'ledger', include_continuity: true, scope })),
  hippo_context: each((scope) => tool('hippo_context', { scope })),
  hippo_assemble: [{ read: tool('hippo_assemble', { session_id: 'raw-s', scope: ROW.scope }) }],
  hippo_drill: [{ read: tool('hippo_drill', { summary_id: 'sum_drill' }) }],
  hippo_inspect: [{ read: tool('hippo_inspect', { id: 'mem_row' }) }],
  hippo_forget: [{ read: forgetOwn }],
} satisfies Record<string, readonly Call[]>;

const notReads = (reason: string, names: readonly string[]): Record<string, string> =>
  Object.fromEntries(names.map((name) => [name, reason]));
const objectRows = V1_ROWS.map((r) => r.key).filter((key) =>
  /\/v1\/(predictions|decisions|incidents|processes|policies|skills|project-briefs|customer-notes)\b/.test(key),
);
const NOT_A_READ = {
  ...notReads('a browser page that writes no record, exempt by name', ['GET /v1/graph']),
  ...notReads('the quarantine list records its own reads, see scope-review.server.test.ts', ['GET /v1/quarantine']),
  ...notReads('a write that answers with ids and counts', [
    'POST /v1/memories',
    'POST /v1/memories/:id/archive',
    'POST /v1/memories/:id/supersede',
    'POST /v1/memories/:id/promote',
    'DELETE /v1/memories/:id',
    'POST /v1/outcome',
    'POST /v1/quarantine/:id/approve',
    'POST /v1/quarantine/:id/reject',
    'POST /v1/quarantine/:id/edit',
    'POST /v1/quarantine/:id/merge',
    'POST /v1/connectors/slack/events',
    'POST /v1/connectors/github/events',
    'hippo_remember',
    'hippo_supersede',
    'hippo_outcome',
  ]),
  ...notReads('keys, audit rows, ids, counts and fixed text, never memory text', [
    'POST /v1/vectors/nearest',
    'POST /v1/vectors/query',
    'POST /v1/sleep',
    'hippo_sleep',
    'POST /v1/auth/keys',
    'GET /v1/auth/keys',
    'DELETE /v1/auth/keys/:keyId',
    'POST /v1/auth/keys/:keyId/grants',
    'DELETE /v1/auth/keys/:keyId/grants',
    'GET /v1/audit',
    'hippo_status',
    'hippo_conflicts',
    'hippo_predict_baserate',
  ]),
  ...notReads('objects have no scope, and a brief refresh reads under the default deny', objectRows),
  ...notReads('off on a shared store', ['hippo_learn', 'hippo_resolve', 'hippo_share', 'hippo_peers']),
};

describe('a shared store', () => {
  let store: Store;
  beforeAll(async () => {
    store = await start({ sharedStore: true });
  });
  afterAll(() => store.server.stop());

  it('records exactly the scopes whose text each route and tool answers with', async () => {
    const names = [...V1_ROWS.map((r) => r.key), ...TOOLS.map((t) => t.name)];
    const reads = { ...ROUTE_READS, ...TOOL_READS };
    expect([...Object.keys(reads), ...Object.keys(NOT_A_READ)].sort()).toEqual([...names].sort());

    const found: Record<string, string[]> = {};
    for (const [name, calls] of Object.entries<readonly Call[]>(reads)) {
      for (const { scope, read } of calls) {
        const who = name === 'POST /v1/context/prompt' ? await newHookCaller(store) : await newPerson(store);
        const reply = await read(store, who);
        const shown = shownIn(reply.text);
        const label = `${name} ${scope ?? ''}: ${reply.text}`;
        expect({ ok: reply.ok, recorded: recorded(store, who) }, label).toEqual({ ok: true, recorded: shown });
        // A snapshot in one scope and an event in another: naming one scope brings back that piece alone.
        const others = scope ? shown.filter((s) => s !== scope) : [];
        expect(others, label).toEqual([]);
        if (name === 'POST /v1/context/prompt') expect(reply.text, label).toContain(OPEN_PIN);
        if (shown.length > 0) found[name] = [...new Set([...(found[name] ?? []), ...shown])].sort();
      }
    }
    // The walk must find the known reads, or it proves nothing.
    const row = [ROW.scope];
    const all = [...CONTINUITY].sort();
    expect(found).toEqual({
      'GET /v1/memories': row,
      'GET /v1/sessions/:id/assemble': row,
      'GET /v1/recall/drill/:id': row,
      'GET /v1/memories/:id': row,
      hippo_recall: all,
      hippo_context: all,
      hippo_assemble: row,
      hippo_drill: row,
      hippo_inspect: row,
      hippo_forget: row,
    });
  });

  const tail = { fresh_tail_count: 1, fresh_tail_session_id: 'tail-s', scope: TAIL.scope };
  const tailHttp = get(
    `/v1/memories?${new URLSearchParams({ ...tail, q: 'unmatched', fresh_tail_count: '1' }).toString()}`,
  );
  const marmot = 'q=marmot%20burrow';
  // Each row: the scopes whose text the answer carries, then the scopes on record.
  it.each<[string, string[], string[], Read]>([
    ['a fresh-tail row over HTTP', [TAIL.scope], [TAIL.scope], tailHttp],
    ['a fresh-tail row over MCP', [TAIL.scope], [TAIL.scope], tool('hippo_recall', { query: 'unmatched', ...tail })],
    ['no tail row that the budget left out', [], [], tool('hippo_recall', { query: 'unmatched', ...tail, budget: 1 })],
    ['a summary row over HTTP', [SUM.scope], [SUM.scope], get('/v1/memories?q=quartz&limit=1')],
    ['a summary row over MCP', [SUM.scope], [SUM.scope], tool('hippo_recall', { query: 'quartz' })],
    [
      'the row kept over HTTP, not one cut after it ranked',
      [KEPT.scope],
      [KEPT.scope],
      get(`/v1/memories?${marmot}&limit=1`),
    ],
    [
      'the row kept over MCP, not one cut after it ranked',
      [KEPT.scope],
      [KEPT.scope],
      tool('hippo_recall', { query: 'marmot burrow', budget: 1 }),
    ],
    [
      'a continuity block that the MCP budget left out, on the safe side',
      [],
      [SNAP.scope],
      tool('hippo_recall', { query: 'unmatched', include_continuity: true, scope: SNAP.scope, budget: 1 }),
    ],
    [
      'the drilled children that the limit left in, each in its own scope',
      [KEPT.scope, SUM.scope],
      [KEPT.scope, SUM.scope],
      get('/v1/recall/drill/sum_two?limit=1'),
    ],
    [
      'nothing when assemble evicts each row',
      [],
      [],
      get(`/v1/sessions/raw-s/assemble?${rowScope}&budget=1&freshTail=0`),
    ],
    [
      'nothing from HTTP continuity, which names no project on a shared store',
      [],
      [],
      get(`/v1/memories?q=unmatched&include_continuity=1&scope=${SNAP.scope}`),
    ],
    ...[SNAP, HAND, EVENT].map(({ scope, text }): [string, string[], string[], Read] => [
      `${text} from MCP continuity when no row matches`,
      [scope],
      [scope],
      tool('hippo_recall', { query: 'unmatched', include_continuity: true, scope }),
    ]),
  ])('records %s', async (_name, shown, expected, read) => {
    const who = await newPerson(store);
    const reply = await read(store, who);
    expect({ ok: reply.ok, shown: shownIn(reply.text) }, reply.text).toEqual({ ok: true, shown });
    expect(recorded(store, who)).toEqual(expected);
  });

  it('ranks both marmot rows when nothing cuts one', async () => {
    const who = await newPerson(store);
    await get(`/v1/memories?${marmot}`)(store, who);
    expect(recorded(store, who)).toEqual([CUT.scope, KEPT.scope]);
  });

  const member = (who: Person): Actor => ({
    subject: `api_key:${who.owner}`,
    role: 'member',
    owner: who.owner,
    scopes: PRIVATE.map((p) => p.scope),
  });

  // Core HTTP names no project, so only a caller of retrieve gets the continuity block from that path.
  it.each([SNAP, HAND, EVENT])('records $text from retrieve when no row matches', async ({ scope, text }) => {
    const who = await newPerson(store);
    const ctx = apiCtx(store.root, 'default', member(who));
    const project = { name: PROJECT, legacyName: PROJECT, aliases: [] };
    const opts = { query: 'unmatched', filter: { scope, project }, window: { includeContinuity: true } };
    const result = await retrieve(ctx, opts);
    expect({ rows: result.results, shown: shownIn(JSON.stringify(result)) }).toEqual({ rows: [], shown: [scope] });
    expect(JSON.stringify(result)).toContain(text);
    expect(recorded(store, who)).toEqual([scope]);
  });

  // Neither is reachable by name over core HTTP or MCP: a pinned-only read and a search, each in one exact scope.
  it.each([
    { read: { pinnedOnly: true }, scope: PIN.scope, id: 'mem_pin' },
    { read: { q: 'ledger' }, scope: ROW.scope, id: 'mem_row' },
  ])('records a context read of $scope', async ({ read, scope, id }) => {
    const who = await newPerson(store);
    const ctx = apiCtx(store.root, 'default', member(who));
    const result = await contextGet(ctx, { ...read, exactScope: scope, currentProject: PROJECT });
    expect(result.entries.map((e) => e.entry.id)).toContain(id);
    expect(recorded(store, who)).toEqual([scope]);
  });

  it('records each tail row of a presenter that names none', async () => {
    const who = await newPerson(store);
    const window = { freshTailCount: 1, freshTailSessionId: 'tail-s' };
    const opts = { query: 'unmatched', filter: { scope: TAIL.scope }, window };
    const showNothing = () => ({ ids: [], hints: { anchoring: null, availability: null } });
    await retrieveRanking(apiCtx(store.root, 'default', member(who)), opts, showNothing);
    expect(recorded(store, who)).toEqual([TAIL.scope]);
  });

  const rowReads: [string, Read][] = [
    ['HTTP recall', get(`/v1/memories?q=ledger&${rowScope}`)],
    ['MCP hippo_recall', tool('hippo_recall', { query: 'ledger', scope: ROW.scope })],
    ['MCP hippo_context', tool('hippo_context', { scope: ROW.scope })],
    ['HTTP assemble', get(`/v1/sessions/raw-s/assemble?${rowScope}`)],
    ['MCP hippo_assemble', tool('hippo_assemble', { session_id: 'raw-s', scope: ROW.scope })],
    ['HTTP drill', get('/v1/recall/drill/sum_drill')],
    ['MCP hippo_drill', tool('hippo_drill', { summary_id: 'sum_drill' })],
  ];
  const readWrites = () =>
    onHandle(store.root, (db) => ({
      traces: db.prepare('SELECT COUNT(*) AS n FROM recall_traces').get()?.n,
      retrieved: db.prepare('SELECT SUM(retrieval_count) AS n FROM memories').get()?.n,
    }));

  /** The read fails, its reply holds no memory text, and it left no trace or strengthen behind. */
  async function expectRefused(read: Read, who: Person): Promise<void> {
    const before = readWrites();
    const reply = await read(store, who);
    expect(reply.ok, reply.text).toBe(false);
    if (!reply.text.includes('"jsonrpc"')) expect([500, 503], reply.text).toContain(reply.status);
    expect(shownIn(reply.text), reply.text).toEqual([]);
    expect(readWrites()).toEqual(before);
  }

  it.each(rowReads)('gives %s no text when the record write raises', async (_name, read) => {
    const who = await newPerson(store);
    const fail = "CREATE TRIGGER fail_read BEFORE INSERT ON private_reads BEGIN SELECT RAISE(ABORT, 'no record'); END";
    onHandle(store.root, (db) => db.exec(fail));
    try {
      await expectRefused(read, who);
    } finally {
      onHandle(store.root, (db) => db.exec('DROP TRIGGER fail_read'));
    }
  });

  it.each([SUM.scope, KEPT.scope])(
    'gives HTTP drill no text when the record write raises for %s alone',
    async (scope) => {
      const who = await newPerson(store);
      const fail = `CREATE TRIGGER fail_one BEFORE INSERT ON private_reads WHEN NEW.scope = '${scope}'
      BEGIN SELECT RAISE(ABORT, 'no record'); END`;
      onHandle(store.root, (db) => db.exec(fail));
      try {
        await expectRefused(get('/v1/recall/drill/sum_two?limit=1'), who);
      } finally {
        onHandle(store.root, (db) => db.exec('DROP TRIGGER fail_one'));
      }
    },
  );

  // These two write nothing else, so only the record can meet the lock.
  it.each(rowReads.filter(([name]) => name === 'HTTP drill' || name === 'MCP hippo_assemble'))(
    'gives %s no text when another handle holds the write lock',
    async (_name, read) => {
      const who = await newPerson(store);
      const blocker = new DatabaseSync(join(store.root, 'hippo.db'));
      blocker.exec('BEGIN IMMEDIATE');
      try {
        await expectRefused(read, who);
      } finally {
        blocker.exec('ROLLBACK');
        blocker.close();
      }
    },
  );
});

it.each<[string, { readonly sharedStore?: boolean }, boolean]>([
  ['a single-user store', {}, false],
  ['a read-only root', { sharedStore: true }, true],
])('writes no record on %s, and its recall answers', async (_name, config, readOnly) => {
  const store = await start(config);
  try {
    const who = await newPerson(store);
    if (readOnly) vi.stubEnv('HIPPO_READ_ONLY', '1');
    const reply = await get(`/v1/memories?q=ledger&${rowScope}`)(store, who);
    expect({ ok: reply.ok, shown: shownIn(reply.text) }).toEqual({ ok: true, shown: [ROW.scope] });
    expect(recorded(store, who)).toEqual([]);
  } finally {
    await store.server.stop();
  }
});
