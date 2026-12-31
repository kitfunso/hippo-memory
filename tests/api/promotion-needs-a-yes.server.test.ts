// On a shared store a promote with `to` writes a held copy; only an admin's yes makes it live.
import { mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminActor } from '../../src/api/index.js';
import { promote } from '../../src/api/memories/promote.js';
import { BadRequestError } from '../../src/base/errors/api-errors.js';
import { StoreNotPortedError } from '../../src/base/util/store-blocked.js';
import { promotionReason, promotionSourceOf } from '../../src/base/records/review-kind.js';
import { quarantineScopeFor } from '../../src/base/scope/recall-scope.js';
import { USER_RULE_TAG, type MemoryEntry } from '../../src/base/memory/entry.js';
import { savedAt } from '../../src/base/memory/saved-day.js';
import type { JsonObject, JsonValue } from '../../src/base/util/json.js';
import { INSTRUCTION_LIKE_TAG, UNTRUSTED_ORIGIN_TAG } from '../../src/domain/trust/instruction-detect.js';
import { serve, type ResolvedBearer, type ServerHandle } from '../../src/server.js';
import { createApiKey, grantScope } from '../../src/store/sqlite/keys/auth.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { boundPort } from '../_helpers/listen.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { portOnlyStore } from '../_helpers/port-only-store.js';
import { loadAllEntries, readEntry, writeEntry } from '../_helpers/root-forms.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { restubBeforeEach } from '../_helpers/restub-before-each.js';
import { onHandle } from '../_helpers/test-session.js';

const A = 'default';
const B = 'tenant-b';
const PAY = 'team:private:payments';

let root: string;
let base: string;
let server: ServerHandle;
let folder: string;
const people = new Map<string, ResolvedBearer>([['ext.vi', { tenantId: A, subject: 'vi', role: 'viewer' }]]);
const keys = { admin: '', ana: '', bo: '', carol: '', adminB: '' };
type Who = keyof typeof keys | 'viewer';

function mint(tenantId: string, owner: string, role: 'member' | 'admin', scopes: readonly string[] = []): string {
  return onHandle(root, (db) => {
    const key = createApiKey(db, { tenantId, role, ownerSubject: owner });
    for (const scope of scopes) grantScope(db, key.keyId, scope);
    return key.plaintext;
  });
}

beforeAll(async () => {
  ({ root, base } = makeStore('promotion', {
    config: { sharedStore: true, embeddings: { enabled: false }, review: { enabled: false } },
  }));
  vi.stubEnv('HIPPO_HOME', makeRoot('promotion-global'));
  folder = join(base, 'payments');
  mkdirSync(join(folder, '.git'), { recursive: true });
  server = await serve({
    hippoRoot: root,
    port: 0,
    rateLimits: { perAddress: 'off', perCaller: 'off' },
    authResolver: (token) => people.get(token) ?? null,
  });
  keys.admin = mint(A, 'root', 'admin');
  keys.ana = mint(A, 'ana', 'member', [PAY, 'team:private:x']);
  keys.bo = mint(A, 'bo', 'member');
  keys.carol = mint(A, 'carol', 'member', [PAY]);
  keys.adminB = mint(B, 'other', 'admin');
});
restubBeforeEach('HIPPO_HOME');
afterAll(() => server.stop());

async function send(who: Who, method: string, path: string, body?: JsonValue) {
  const res = await fetch(`${server.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${who === 'viewer' ? 'ext.vi' : keys[who]}`,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

let made = 0;
/** A source row with its own words, so a recall finds one row's text alone. */
function source(over: Partial<MemoryEntry> = {}): MemoryEntry {
  const n = ++made;
  const row = {
    ...createMemory(`lesson quokka${n} : restart the ledger worker after a schema change`),
    originProject: 'payments',
    owner: 'ana',
    ...over,
  };
  writeEntry(root, row);
  return row;
}

const ask = (who: Who, id: string, to: string, extra: JsonObject = { project: { name: 'payments' } }) =>
  send(who, 'POST', `/v1/memories/${id}/promote`, { to, ...extra });

async function held(id: string, to = 'company', who: Who = 'ana'): Promise<string> {
  const reply = await ask(who, id, to);
  expect(reply.status, reply.text).toBe(200);
  // SAFETY: a 200 of the promote route is a PromoteResult.
  const done = JSON.parse(reply.text) as { globalId: string; held?: boolean; sourceId: string };
  expect(done).toEqual({ ok: true, sourceId: id, globalId: expect.stringMatching(/^g_[0-9a-f]{12}$/), held: true });
  return done.globalId;
}

const approve = (who: Who, id: string) => send(who, 'POST', `/v1/quarantine/${id}/approve`, {});
const reject = (who: Who, id: string) => send(who, 'POST', `/v1/quarantine/${id}/reject`, {});

interface Listed {
  readonly id: string;
  readonly kind: string;
  readonly sourceChanged?: true;
  readonly source?: JsonObject;
}

async function list(who: Who = 'admin'): Promise<readonly Listed[]> {
  const reply = await send(who, 'GET', '/v1/quarantine?limit=500');
  expect(reply.status, reply.text).toBe(200);
  // SAFETY: a 200 from the list route is this shape.
  return (JSON.parse(reply.text) as { quarantine: Listed[] }).quarantine;
}

/** Whether a read on `path` for the row's own word answers the copy. */
async function finds(who: Who, path: 'memories' | 'context', row: MemoryEntry, copy: string): Promise<boolean> {
  const word = /quokka\d+/.exec(row.content)?.[0] ?? '';
  const project = path === 'context' ? '&project=billing' : '';
  const reply = await send(who, 'GET', `/v1/${path}?q=${word}${project}`);
  expect(reply.status, reply.text).toBe(200);
  return reply.text.includes(copy);
}

const rows = () => loadAllEntries(root, A).length;

describe('a promote with `to` waits for an admin', () => {
  it('shows a second project nothing before the yes and the lesson after it, with review mode off', async () => {
    const row = source();
    const id = await held(row.id);
    expect(await finds('bo', 'context', row, id)).toBe(false);
    expect((await approve('admin', id)).status).toBe(200);
    expect(await finds('bo', 'context', row, id)).toBe(true);
    expect(readEntry(root, id)?.scope).toBeNull();
    const audited = onHandle(root, (db) => auditRowsOn(db)).find((a) => a.op === 'promote' && a.targetId === row.id);
    expect(audited?.metadata).toEqual({ sourceId: row.id, to: 'company', heldId: id });
  });

  it('keeps the day the lesson was first saved', async () => {
    const row = source({ created: '2026-11-20T12:00:00.000Z' });
    const id = await held(row.id);
    await approve('admin', id);
    expect(savedAt(readEntry(root, id)!)).toBe(row.created);
  });

  it('shares into a private team scope with the keys that hold its grant, and no other', async () => {
    const row = source();
    const id = await held(row.id, PAY);
    expect(await finds('carol', 'memories', row, id)).toBe(false);
    expect((await approve('admin', id)).status).toBe(200);
    expect(await finds('carol', 'memories', row, id)).toBe(true);
    expect(await finds('bo', 'memories', row, id)).toBe(false);
  });

  it('gives another tenant nothing', async () => {
    const row = source();
    const id = await held(row.id);
    expect(await list('adminB')).toEqual([]);
    expect((await approve('adminB', id)).status).toBe(404);
    expect((await ask('adminB', row.id, 'company')).status).toBe(404);
    expect((await send('adminB', 'DELETE', `/v1/memories/${id}`)).status).toBe(404);
    expect((await approve('admin', id)).status).toBe(200);
    expect(await finds('adminB', 'memories', row, id)).toBe(false);
  });

  it('refuses the source owner a supersede or forget of the approved, edited and merged copy', async () => {
    const approved = await held(source().id);
    expect((await approve('admin', approved)).status).toBe(200);
    const toEdit = await held(source().id);
    const edit = await send('admin', 'POST', `/v1/quarantine/${toEdit}/edit`, { content: 'the edited lesson text' });
    expect(edit.status, edit.text).toBe(200);
    const toMerge = await held(source().id);
    const live = source({ originProject: '' });
    const merge = await send('admin', 'POST', `/v1/quarantine/${toMerge}/merge`, {
      into: live.id,
      content: 'the merged lesson text',
    });
    expect(merge.status, merge.text).toBe(200);
    // SAFETY: a 200 of edit and merge names the new row.
    const newIds = [edit, merge].map((r) => (JSON.parse(r.text) as { newId: string }).newId);

    for (const id of [approved, ...newIds]) {
      expect(readEntry(root, id)).toMatchObject({ owner: null, scope: null, originProject: '' });
      expect((await send('ana', 'POST', `/v1/memories/${id}/supersede`, { content: 'mine again' })).status).toBe(403);
      expect((await send('ana', 'DELETE', `/v1/memories/${id}`)).status).toBe(403);
    }
  });

  it('copies the text and its marks, takes nothing else and leaves the source as it was', async () => {
    const old = createMemory('the pager rota starts on a monday', {
      tags: ['ops', 'source:slack', UNTRUSTED_ORIGIN_TAG, INSTRUCTION_LIKE_TAG, USER_RULE_TAG],
      emotionalValence: 'negative',
      schemaFit: 0.8,
      confidence: 'observed',
      leadIn: 'From the on-call guide:',
      sourceSessionId: 'sess-1',
      artifactRef: 'doc://rota',
      extractedFrom: 'mem_0000000000aa',
      dagParentId: 'mem_0000000000bb',
    });
    const row = source({
      ...old,
      created: '2025-01-01T00:00:00.000Z',
      pinned: true,
      starred: true,
      retrievalCount: 7,
      outcomePositive: 3,
      outcomeNegative: 1,
      outcomeScore: 0.5,
      parents: ['mem_0000000000cc'],
      conflictsWith: ['mem_0000000000dd'],
      originProject: 'payments',
      owner: 'ana',
    });
    const before = readEntry(root, row.id);
    const id = await held(row.id);
    const copy = readEntry(root, id);
    expect(copy).toMatchObject({
      content: row.content,
      leadIn: row.leadIn,
      tags: ['ops', 'source:slack', UNTRUSTED_ORIGIN_TAG, INSTRUCTION_LIKE_TAG],
      layer: row.layer,
      emotionalValence: 'negative',
      schemaFit: 0.8,
      confidence: 'observed',
      traceOutcome: row.traceOutcome,
      tenantId: A,
      owner: null,
      originProject: '',
      scope: quarantineScopeFor(null),
      source: 'promoted:payments',
      retrievalCount: 0,
      outcomePositive: 0,
      outcomeNegative: 0,
      outcomeScore: null,
      pinned: false,
      starred: false,
      parents: [],
      conflictsWith: [],
      dagParentId: null,
      sourceSessionId: null,
      artifactRef: null,
      extractedFrom: null,
    });
    expect(copy?.created).not.toBe(row.created);
    expect(readEntry(root, row.id)).toEqual(before);
  });

  it.each([
    ['empty', '', 400],
    ['open', 'team:one', 400],
    ['personal', 'personal:private:ana', 400],
    ['quarantine', quarantineScopeFor(null), 400],
    ['legacy', 'unknown:legacy', 400],
    ['unreadable', 'team:private:other', 403],
    ['present', 'company', 400],
  ])('writes nothing for a %s target', async (name, to, status) => {
    const row = source(name === 'present' ? { originProject: '' } : {});
    const before = rows();
    const reply = await ask('ana', row.id, to);
    expect(reply.status, reply.text).toBe(status);
    expect(rows()).toBe(before);
  });

  it.each([
    ['team:private:x', 200],
    ['slack:private:x', 400],
    ['github:private:x', 400],
    ['unknown:legacy', 400],
  ])('answers a source in %s with %d', async (scope, status) => {
    const row = source({ scope });
    const reply = await ask('admin', row.id, 'company');
    expect(reply.status, reply.text).toBe(status);
  });

  it('lists the source scope, project and asker over HTTP and in the CLI', async () => {
    const row = source({ scope: PAY });
    const id = await held(row.id);
    expect((await list()).find((item) => item.id === id)).toMatchObject({
      kind: 'promotion',
      source: { id: row.id, scope: PAY, project: 'payments', askedBy: 'ana' },
    });
    const env = { ...process.env, HIPPO_API_KEY: keys.admin };
    const shown = await runCliAs(['quarantine', 'list', '--server', server.url], { cwd: folder, env });
    expect(shown.stdout).toContain(`from project payments, scope ${PAY}, to company, asked by ana`);
    const done = await runCliAs(['quarantine', 'approve', id, '--server', server.url], { cwd: folder, env });
    expect(done.stdout).toContain(`Approved ${id}: live for company.`);
  });

  it.each([
    ['names with a space, a quote and a comma', { scope: 'team:private:a b, "c"', project: 'x, "y" z' }],
    ['a null scope', { scope: null, project: 'payments' }],
    ['a null project', { scope: PAY, project: null }],
  ])('reads back the reason it wrote for %s', (_name, names) => {
    const asked = { id: 'mem_31d0', askedBy: 'ana "a", b', ...names };
    const reason = promotionReason(asked);
    expect(reason).toContain(names.project === null ? 'from no project' : JSON.stringify(names.project));
    expect(reason).toMatch(names.scope === null ? /, no scope$/ : /, scope ".*"$/);
    expect(promotionSourceOf(reason)).toEqual(asked);
    expect(promotionSourceOf(reason.replace('asked to share', 'asked to shore'))).toBeNull();
  });

  it.each<[string, (row: MemoryEntry) => Promise<void> | void]>([
    ['text', (row) => writeEntry(root, { ...row, content: 'a different lesson now' })],
    ['lead-in', (row) => writeEntry(root, { ...row, leadIn: 'Only on Fridays:' })],
    ['scope', (row) => writeEntry(root, { ...row, scope: PAY })],
    ['project', (row) => writeEntry(root, { ...row, originProject: 'billing' })],
    ['superseding', (row) => writeEntry(root, { ...row, supersededBy: 'mem_0000000000ee' })],
    ['removal', async (row) => expect((await send('admin', 'DELETE', `/v1/memories/${row.id}`)).status).toBe(200)],
  ])('refuses the yes after a change of the source %s, and takes a reject', async (_name, change) => {
    const row = source();
    const id = await held(row.id);
    await change(row);
    expect((await list()).find((item) => item.id === id)?.sourceChanged).toBe(true);
    const reply = await approve('admin', id);
    expect(reply.status).toBe(409);
    expect(reply.text).toContain('reject it, then promote the new row');
    expect(reply.text).not.toContain('hippo forget');
    const env = { ...process.env, HIPPO_API_KEY: keys.admin };
    for (const at of [[], ['--server', server.url]]) {
      const shown = await runCliAs(['quarantine', 'list', ...at], { cwd: base, env });
      expect(shown.stdout).toContain('source changed: reject it, then promote the new row\n');
    }
    expect((await reject('admin', id)).status).toBe(200);
  });

  it('answers a repeat with the state of the first one', async () => {
    const [waiting, approved, rejected, deleted] = [source(), source(), source(), source()];
    const again = async (row: MemoryEntry, words: string) => {
      const reply = await ask('ana', row.id, 'company');
      expect(reply.status, reply.text).toBe(409);
      expect(reply.text).toContain(words);
    };
    await held(waiting.id);
    await again(waiting, 'already waits');
    expect((await approve('admin', await held(approved.id))).status).toBe(200);
    await again(approved, 'was approved');
    expect((await reject('admin', await held(rejected.id))).status).toBe(200);
    await again(rejected, 'was rejected');
    const id = await held(deleted.id);
    expect((await send('admin', 'DELETE', `/v1/memories/${id}`)).status).toBe(200);
    expect((await list()).map((item) => item.id)).not.toContain(id);
    await again(deleted, 'waits, but its copy was deleted; promote a new row');
    expect((await reject('admin', id)).status).toBe(200);
    await again(deleted, 'was rejected, but its copy was deleted; promote a new row');
  });

  it('takes a new request for a row that changed in place', async () => {
    const row = source();
    const first = await held(row.id);
    writeEntry(root, { ...row, originProject: '', scope: PAY });
    expect((await reject('admin', first)).status).toBe(200);
    const second = await held(row.id);
    expect(second).not.toBe(first);
    expect((await approve('admin', second)).status).toBe(200);
  });

  it('prints each name on one line with no hidden character', async () => {
    const row = source({ originProject: 'pay\u001b[2J\u202e\u2028ments' });
    const id = await held(row.id, 'company', 'admin');
    const env = { ...process.env, HIPPO_API_KEY: keys.admin };
    const shown = await runCliAs(['quarantine', 'list', '--server', server.url], { cwd: folder, env });
    expect(shown.stdout).toContain('from project pay[2Jments, to company, asked by root');
    expect((await reject('admin', id)).status).toBe(200);
  });

  it('holds one item for two equal requests at once', async () => {
    const row = source();
    const replies = await Promise.all([ask('ana', row.id, 'company'), ask('ana', row.id, 'company')]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('refuses a viewer and a member without the project', async () => {
    const row = source();
    expect((await ask('viewer', row.id, 'company')).status).toBe(403);
    const bare = await ask('ana', row.id, 'company', {});
    expect(bare.status).toBe(400);
    expect(bare.text).toContain("a shared store needs the caller's project");
  });

  it('writes nothing on a store with no review queue', async () => {
    const row = source();
    const before = rows();
    const ctx = apiCtx(root, A, adminActor('test'));
    const unported = { ...ctx, store: portOnlyStore(root) };
    await expect(promote(unported, row.id, { to: 'company' })).rejects.toBeInstanceOf(StoreNotPortedError);
    expect(rows()).toBe(before);
  });

  it('runs from the CLI through the running server', async () => {
    const row = source();
    const env = { ...process.env, HIPPO_API_KEY: keys.admin };
    for (const at of [[], ['--server', server.url]]) {
      const done = await runCliAs(['promote', at.length ? source().id : row.id, '--to', 'company', ...at], {
        cwd: at.length ? folder : base,
        env,
      });
      expect(done.status, done.stderr).toBe(0);
      expect(done.stdout).toMatch(/^Held for review as g_[0-9a-f]{12}\. An admin must approve it\./m);
    }
  });
});

describe('where `to` does not apply', () => {
  it('answers 400 on one computer, by api and route, and leaves a plain promote as it was', async () => {
    const { root: own } = makeStore('promotion-own', { config: { embeddings: { enabled: false } } });
    const row = createMemory('the ferry timetable changes in october');
    writeEntry(own, row);
    await expect(promote(apiCtx(own), row.id, { to: 'company' })).rejects.toThrow(BadRequestError);
    const cli = await runCliAs(['promote', row.id, '--to', 'company'], { cwd: join(own, '..') });
    expect(cli.status).toBe(1);
    expect(cli.stderr).toContain('Failed to promote: `to` needs a team server');
    const laptop = await serve({ hippoRoot: own, port: 0, authResolver: () => adminOfA });
    try {
      const url = `${laptop.url}/v1/memories/${row.id}/promote`;
      const headers = { authorization: 'Bearer ext.root', 'content-type': 'application/json' };
      const refused = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ to: 'company' }) });
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain('`to` needs a team server');
      const plain = await fetch(url, { method: 'POST', headers });
      expect(await plain.json()).toEqual({ ok: true, sourceId: row.id, globalId: expect.stringMatching(/^g_/) });
    } finally {
      await laptop.stop();
    }
  });

  it('fails the CLI against a server that ignores `to`', async () => {
    const old: Server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, sourceId: 'mem_1', globalId: 'mem_1', originProject: 'payments' }));
    });
    const url = `http://127.0.0.1:${await boundPort(old.listen(0, '127.0.0.1'))}`;
    try {
      const env = { ...process.env, HIPPO_API_KEY: 'any-key' };
      const done = await runCliAs(['promote', 'mem_1', '--to', 'company', '--server', url], { cwd: folder, env });
      expect(done.status).toBe(1);
      expect(done.stderr).toContain('this server is too old for --to: it ran a plain promote and held nothing');
    } finally {
      old.close();
    }
  });

  it.each([
    [
      'a web page',
      '<html>hello</html>',
      (url: string) => `${url} answered, but not with JSON, so it is not a hippo server: check the --server address`,
    ],
    [
      'JSON of another shape',
      '{"ok":true}',
      (url: string) =>
        `${url} answered, but its reply could not be read, so the write may already have been applied. Check on the server before you run it again.`,
    ],
  ])('says what answered when a 200 holds %s', async (_name, body, reason) => {
    const other: Server = createServer((_req, res) => res.end(body));
    const url = `http://127.0.0.1:${await boundPort(other.listen(0, '127.0.0.1'))}`;
    try {
      const env = { ...process.env, HIPPO_API_KEY: 'any-key' };
      const done = await runCliAs(['promote', 'mem_1', '--server', url], { cwd: folder, env });
      expect([done.status, done.stderr]).toEqual([1, `Failed to promote: ${reason(url)}\n`]);
    } finally {
      other.close();
    }
  });

  it('prints the server refusal of a scope on one line, with who can do it', async () => {
    const env = { ...process.env, HIPPO_API_KEY: keys.ana };
    const args = ['promote', source({ originProject: '' }).id, '--to', 'team:private:zz', '--server', server.url];
    const done = await runCliAs(args, { cwd: folder, env });
    const reason =
      'scope team:private:zz requires admin role or a grant: use an admin key, or ask an admin for a grant';
    // The in-process server logs to the same stream.
    const printed = done.stderr.split('\n').filter((line) => !line.startsWith('[hippo]'));
    expect([done.status, printed]).toEqual([1, [`Failed to promote: ${reason}`, '']]);
  });

  it('names the address and the cause when nothing listens', async () => {
    const gone: Server = createServer();
    const url = `http://127.0.0.1:${await boundPort(gone.listen(0, '127.0.0.1'))}`;
    await new Promise((done) => gone.close(done));
    const env = { ...process.env, HIPPO_API_KEY: 'any-key' };
    const done = await runCliAs(['promote', 'mem_1', '--to', 'company', '--server', url], { cwd: folder, env });
    expect([done.status, done.stderr]).toEqual([1, `Failed to promote: cannot reach ${url} (ECONNREFUSED)\n`]);
  });
});

const adminOfA: ResolvedBearer = { tenantId: A, subject: 'root', role: 'admin' };
