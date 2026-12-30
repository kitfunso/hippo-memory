// `hippo quarantine --server` works the queue of a team server with no local store, and prints every held text whole.
import { existsSync, mkdirSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { quarantineScopeFor } from '../../src/base/scope/recall-scope.js';
import { serve, type ServerHandle } from '../../src/server.js';
import { recordQuarantine } from '../../src/store/sqlite/connectors/quarantine.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { reached } from '../../src/surface/cli/client.js';
import { mintAdminKey } from '../_helpers/admin-server.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { boundPort } from '../_helpers/listen.js';
import { makeStore } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { writeEntry, sqliteStore } = sessionPerTest();

let base: string;
let root: string;
let bare: string;
let server: ServerHandle;
interface Keys {
  readonly admin: string;
  readonly member: string;
  readonly other: string;
}
let keys: Keys;

beforeAll(async () => {
  ({ base, root } = makeStore('quarantine-server-flag', { config: { embeddings: { enabled: false } } }));
  bare = join(base, 'bare');
  mkdirSync(bare);
  server = await serve({ hippoRoot: root, port: 0, rateLimits: { perAddress: 'off', perCaller: 'off' } });
  const mint = (tenantId: string, role: 'admin' | 'member') =>
    onHandle(root, (db) => createApiKey(db, { tenantId, role, ownerSubject: 'mia' })).plaintext;
  keys = { admin: mintAdminKey(root), member: mint('default', 'member'), other: mint('tenant-b', 'admin') };
});

afterAll(async () => {
  await server.stop();
});

function hold(content: string, store = root, tenantId = 'default'): string {
  const row = { ...createMemory(content, { tenantId }), scope: quarantineScopeFor(null), originProject: '' };
  writeEntry(store, row);
  const record = { tenantId, originalScope: null, reason: 'pattern:test', actor: 'test' };
  onHandle(store, (db) => recordQuarantine(db, { ...record, memoryId: parseMemoryId(row.id) }));
  return row.id;
}

function live(content: string): string {
  const row = { ...createMemory(content), originProject: '' };
  writeEntry(root, row);
  return row.id;
}

async function statusOf(id: string): Promise<string | undefined> {
  const records = await sqliteStore(root).quarantine.listQuarantined('default', { status: 'all', limit: 1000 });
  return records.find((r) => r.memoryId === id)?.status;
}

/** `hippo quarantine <args>`; no run may print a key. */
async function run(args: readonly string[], { cwd = bare, key = keys.admin, readOnly = '' } = {}) {
  const home = join(base, 'home');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    HIPPO_HOME: join(home, '.hippo'),
    HIPPO_API_KEY: key,
    HIPPO_READ_ONLY: readOnly,
  };
  const done = await runCliAs(['quarantine', ...args], { cwd, env });
  for (const secret of Object.values(keys)) expect(done.stdout + done.stderr).not.toContain(secret);
  return done;
}

const remote = (...args: string[]) => run([...args, '--server', `${server.url}/`]);
const timesListed = (out: string, id: string) => out.split(`--- ${id} `).length - 1;
const long = (last: string) => `${'the billing rota is shared '.repeat(37)}${last}`;

describe('hippo quarantine --server, from a folder with no .hippo', () => {
  it('lists, approves, rejects, edits and merges, and makes no local store', async () => {
    const [a, b, c, d] = ['one', 'two', 'three', 'four'].map((n) => hold(`held note number ${n}`));
    const into = live('the billing rota is in the shared calendar');

    const list = await remote('list');
    expect(list.status).toBe(0);
    expect(list.stdout).toContain('held note number one');
    expect(list.stdout).not.toContain('Approve: hippo quarantine');
    expect((await remote('approve', a)).stdout).toContain(`Approved ${a}`);
    expect((await remote('reject', b)).stdout).toContain(`Rejected ${b}`);
    expect((await remote('edit', c, 'the billing rota moved to Friday')).stdout).toContain(`Edited ${c}: approved as`);
    const merged = await remote('merge', d, into, 'the billing rota is on the team page');
    expect(merged.stdout).toContain(`Merged ${d} into ${into}: approved as`);

    expect(await Promise.all([a, b, c, d].map(statusOf))).toEqual(['approved', 'rejected', 'approved', 'approved']);
    expect(existsSync(join(bare, '.hippo'))).toBe(false);
    expect(existsSync(join(base, 'home', '.hippo'))).toBe(false);
  });

  it('prints a held text of 1000 characters to its last word, as a local store does', async () => {
    hold(long('zanzibar'));

    expect((await remote()).stdout).toContain('zanzibar');
    expect((await run([], { cwd: base })).stdout).toContain('zanzibar');
  });

  it('prints two texts of 700 KB whole, and every item of more than one page one time', async () => {
    const big = ['quokka', 'numbat'].map((last) => [hold(`${'x '.repeat(350_000)}${last}`), last]);
    const many = Array.from({ length: 25 }, (_, i) => hold(`paged note ${i}`));

    const { stdout } = await remote();

    for (const [id, last] of big) {
      expect(stdout).toContain(last);
      expect(timesListed(stdout, id)).toBe(1);
    }
    expect(many.map((id) => timesListed(stdout, id))).toEqual(many.map(() => 1));
    // One at a time: each run swaps the process cwd and env.
    for (const [id] of big) await remote('reject', id);
  });

  it('gives a member the server 403 text, and changes nothing', async () => {
    const id = hold('held note for a member');

    const done = await run(['approve', id, '--server', server.url], { key: keys.member });

    expect(done.status).toBe(1);
    expect(done.stderr).toMatch(new RegExp(`^Could not approve ${id}: .*admin`, 'm'));
    expect(await statusOf(id)).toBe('pending');
    const list = await run(['list', '--server', server.url], { key: keys.member });
    expect(list.status).toBe(1);
    // The in-process server logs to the same stream.
    const printed = list.stderr.split('\n').filter((line) => !line.startsWith('[hippo]'));
    expect(printed).toEqual(['Error: /v1/quarantine requires admin role', '']);
  });

  it('shows and decides nothing for another tenant', async () => {
    const id = hold('held note of the default tenant');

    const list = await run(['--all', '--server', server.url], { key: keys.other });
    const done = await run(['approve', id, '--server', server.url], { key: keys.other });

    expect(list.stdout).toContain('No quarantined memories.');
    expect(done.stderr).toContain(`Could not approve ${id}: not quarantined: ${id}`);
    expect(await statusOf(id)).toBe('pending');
  });

  it('prints the server 409 text for a second decision', async () => {
    const id = hold('held note decided twice');
    await remote('approve', id);

    const done = await remote('approve', id);

    expect(done.status).toBe(1);
    expect(done.stderr).toContain(`Could not approve ${id}: ${id} is already approved`);
  });

  it.each([
    ['the default company', 'default', () => keys.admin, 'on the machine of this store, in its folder'],
    ['another company', 'tenant-b', () => keys.other, 'in its folder, with HIPPO_TENANT set to tenant-b'],
  ])('names the commands for a rejected text of %s, and where they work', async (_name, tenant, key, place) => {
    const id = hold(`held note that ${tenant} rejects`, root, tenant);

    const done = await run(['reject', id, '--server', server.url], { key: key() });

    expect(done.stdout).toContain(`${place}: hippo unreject `);
    expect(done.stdout).toContain(`${place}: hippo reject <id> --reason "<why>"`);
    const [mark] = await sqliteStore(root).rejections.list(tenant);
    expect(done.stdout).toContain(`hippo unreject ${mark?.digest.slice(0, 12)}\n`);
  });

  it('sends no write under HIPPO_READ_ONLY=1, and still lists', async () => {
    const id = hold('held note for a read-only caller');
    const spy = vi.spyOn(globalThis, 'fetch');
    const writes = [
      ['approve', id],
      ['reject', id],
      ['edit', id, 'text'],
      ['merge', id, 'mem_into', 'text'],
    ];

    for (const args of writes) {
      const done = await run([...args, '--server', server.url], { readOnly: '1' });
      expect(done.status).toBe(1);
      expect(done.stderr).toContain('read-only: not saved (HIPPO_READ_ONLY=1)');
    }
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect((await run(['--server', server.url], { readOnly: '1' })).stdout).toContain(id);
  });

  it('prints the server 404 text for an id that does not exist', async () => {
    const done = await remote('reject', 'mem_nope');

    expect(done.status).toBe(1);
    expect(done.stderr).toContain('Could not reject mem_nope: not quarantined: mem_nope');
  });
});

describe('hippo quarantine --server, refused before any request', () => {
  it.each([
    ['no HIPPO_API_KEY', () => ['--server', server.url], '', '--server needs a key of that server, in HIPPO_API_KEY'],
    ['plain http to another computer', () => ['--server', 'http://example.com'], 'k', '--server must use https'],
    ['--global', () => ['--server', server.url, '--global'], 'k', 'two different stores'],
    ['--server with no URL', () => ['--server'], 'k', '--server requires a value'],
    ['a key with a line break', () => ['--server', server.url], 'head\ntail', 'HIPPO_API_KEY has characters'],
    ['a query in the address', () => ['--server', `${server.url}?a=1`], 'k', 'no query and no fragment'],
    ['a fragment in the address', () => ['--server', `${server.url}#a`], 'k', 'no query and no fragment'],
  ])('%s', async (_name, args, key, message) => {
    const spy = vi.spyOn(globalThis, 'fetch');

    const done = await run(args(), { key });

    expect(done.status).toBe(1);
    expect(done.stderr).toContain(message);
    expect(done.stdout + done.stderr).not.toContain('tail');
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

/** A server on a free port of this computer that answers every request with `answer`. */
async function fake(answer: RequestListener): Promise<{ readonly server: Server; readonly url: string }> {
  const started = createServer(answer);
  started.listen(0, '127.0.0.1');
  return { server: started, url: `http://127.0.0.1:${await boundPort(started)}` };
}

describe('a server that does not answer as asked', () => {
  it('follows no redirect, so no text reaches the other host', async () => {
    let reachedOther = 0;
    const other = await fake((_req, res) => {
      reachedOther += 1;
      res.end('{}');
    });
    const front = await fake((_req, res) => res.writeHead(307, { location: other.url }).end());

    const list = await run(['--server', front.url]);
    const edit = await run(['edit', 'mem_a', 'private words', '--server', front.url]);

    for (const done of [list, edit]) {
      expect(done.status).toBe(1);
      expect(done.stderr).toContain('the server redirects (307): give --server its final address');
    }
    expect(reachedOther).toBe(0);
    front.server.close();
    other.server.close();
  });

  it('says that a web page is no hippo server, for a list and a decision', async () => {
    const web = await fake((_req, res) => res.end('<html>hello</html>'));

    for (const args of [['list'], ['approve', 'mem_a']]) {
      const done = await run([...args, '--server', web.url]);
      expect(done.status).toBe(1);
      expect(done.stderr).toContain(`${web.url} answered, but not with JSON, so it is not a hippo server`);
      expect(done.stderr).not.toContain('may already have been applied');
    }
    web.server.close();
  });

  it('says no word on the text of a rejected memory when an older server tells nothing of it', async () => {
    const older = await fake((_req, res) =>
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"rejected":"mem_a"}'),
    );

    const done = await run(['reject', 'mem_a', '--server', older.url]);

    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout).toBe('Rejected mem_a: stays quarantined.\n');
    older.server.close();
  });

  it('names the address and the cause when nothing listens', async () => {
    const gone = await fake((_req, res) => res.end());
    await new Promise((done) => gone.server.close(done));

    for (const args of [[], ['approve', 'mem_a']]) {
      const done = await run([...args, '--server', gone.url]);
      expect(done.status).toBe(1);
      expect(done.stderr).toContain(`cannot reach ${gone.url} (ECONNREFUSED)`);
    }
  });

  it('reads one failed connect per address as never connected', async () => {
    const one = (code: string) => Object.assign(new Error(code), { code, syscall: 'connect' });
    const all = new AggregateError([one('ETIMEDOUT'), one('ENETUNREACH')]);
    const down = new TypeError('fetch failed', { cause: Object.assign(all, { code: 'ETIMEDOUT' }) });

    await expect(reached('http://h', true, () => Promise.reject(down))).rejects.toThrow(
      'cannot reach http://h (ETIMEDOUT)',
    );
  });

  it('says that a write may have landed when the connection drops', async () => {
    const drops = await fake((req) => req.socket.destroy());

    const done = await run(['approve', 'mem_a', '--server', drops.url]);

    expect(done.stderr).toContain(`Could not approve mem_a: the connection to ${drops.url} dropped`);
    expect(done.stderr).toContain('may already have been applied. Check on the server before you run it again.');
    expect(done.stderr).not.toContain('Not retrying locally');
    drops.server.close();
  });

  it('says that it cannot reach an https address that serves plain http', async () => {
    const plain = await fake((_req, res) => res.end());
    const url = plain.url.replace('http:', 'https:');

    const done = await run(['approve', 'mem_a', '--server', url]);

    expect(done.stderr).toContain(`cannot reach ${url} (ERR_SSL_`);
    plain.server.close();
  });

  it.each([
    ['UND_ERR_CONNECT_TIMEOUT', 'cannot reach'],
    ['EHOSTUNREACH', 'cannot reach'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'cannot reach'],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'cannot reach'],
    ['CERT_HAS_EXPIRED', 'cannot reach'],
    ['ECONNRESET', 'may already have been applied'],
    ['UND_ERR_HEADERS_TIMEOUT', 'may already have been applied'],
  ])('tells a write that failed with %s: %s', async (code, text) => {
    const cause = Object.assign(new Error('x'), { code });
    const failed = reached('https://hippo.example', true, () =>
      Promise.reject(new TypeError('fetch failed', { cause })),
    );
    await expect(failed).rejects.toThrow(text);
  });
});

describe('a queue longer than the rate limit lets through at once', () => {
  it('lists every item one time', async () => {
    const own = makeStore('quarantine-rate-limit', { config: { embeddings: { enabled: false } } });
    const ids = Array.from({ length: 81 }, (_, i) => hold(`limited note ${i}`, own.root));
    const key = mintAdminKey(own.root);
    const limited = await serve({
      hippoRoot: own.root,
      port: 0,
      rateLimits: { perAddress: 'off', perCaller: { ratePerSec: 5, burst: 2 } },
    });
    const spy = vi.spyOn(globalThis, 'fetch');

    const done = await run(['--server', limited.url], { key });

    // Five pages, so a call past the five is one the limit turned away.
    expect(spy.mock.calls.length).toBeGreaterThan(5);
    spy.mockRestore();
    await limited.stop();
    expect(done.status).toBe(0);
    expect(ids.filter((id) => timesListed(done.stdout, id) !== 1)).toEqual([]);
    expect(done.stdout).not.toContain(key);
  });
});

describe('a local store', () => {
  it('lists all of 101 items one time each, with no HTTP request', async () => {
    const own = makeStore('quarantine-local-pages', { config: { embeddings: { enabled: false } } });
    const ids = Array.from({ length: 101 }, (_, i) => hold(`local note ${i}`, own.root));
    const spy = vi.spyOn(globalThis, 'fetch');

    const { stdout } = await run([], { cwd: own.base });
    const json = await run(['--json'], { cwd: own.base });

    expect(ids.filter((id) => timesListed(stdout, id) !== 1)).toEqual([]);
    // SAFETY: --json prints this shape.
    expect((JSON.parse(json.stdout) as { quarantine: unknown[] }).quarantine).toHaveLength(101);
    expect(stdout).toContain('Approve: hippo quarantine approve <id>');
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('a server that ignores full=1', () => {
  let old: Server;
  let url: string;
  let cursor: string | null = null;
  const item = (id: string, contentPreview: string, more: { readonly sourceChanged?: true } = {}) => ({
    id,
    originalScope: null,
    reason: 'pattern:test',
    status: 'pending',
    quarantinedAt: '2026-01-01T00:00:00.000Z',
    contentPreview,
    ...more,
  });
  const items = [
    item('mem_long', 'y'.repeat(200)),
    item('mem_short', 'a short held text'),
    item('mem_merge', 'a held merge', { sourceChanged: true }),
  ];

  beforeAll(async () => {
    old = createServer((_req, res) => res.end(JSON.stringify({ quarantine: items, next_cursor: cursor })));
    old.listen(0, '127.0.0.1');
    url = `http://127.0.0.1:${await boundPort(old)}`;
  });
  afterAll(() => {
    old.close();
  });

  it('prints each preview with no kind word, and marks only the cut one', async () => {
    const { stdout } = await run(['--server', url]);
    const block = (id: string) => stdout.split(`--- ${id} `)[1].split('\n---')[0];

    expect(block('mem_long')).toContain(`[pending review]\n    ${'y'.repeat(200)}\n    cut at 200 characters\n`);
    expect(block('mem_short')).toContain('[pending review]\n    a short held text\n    pattern:test');
    expect(block('mem_merge')).toContain('source changed: reject it\n');
    expect(stdout).not.toContain('hippo forget');
  });

  it('stops when a cursor comes back twice', async () => {
    cursor = 'same';

    const done = await run(['--server', url]);

    expect(done.status).toBe(1);
    expect(done.stderr).toContain('a cursor came back twice');
  });
});
