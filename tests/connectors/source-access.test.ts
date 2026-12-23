// A host reads who can see a Slack channel or a GitHub repository: the whole list, or an error.
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectorTenant, githubRepoAccessFromEnv, slackAccessReader } from '../../src/server.js';
import '../../src/surface/cli/github-access.js';
import { githubRepoAccessReader } from '../../src/surface/connectors/github/access.js';
import { staticTokenSource } from '../../src/surface/connectors/github/octokit-client.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import { onHandle } from '../_helpers/test-session.js';

interface Canned {
  readonly status?: number;
  readonly body?: JsonValue;
  readonly headers?: Record<string, string>;
}

const json = ({ status = 200, body = {}, headers }: Canned): Response =>
  new Response(JSON.stringify(body), { status, headers });

/** Answers each call with the next reply; the last one repeats. */
function slack(...replies: Canned[]) {
  const pauses: number[] = [];
  const fetchImpl: typeof fetch = async () => json((replies.length > 1 ? replies.shift() : replies[0]) ?? {});
  const reader = slackAccessReader('xoxb-test', { fetchImpl, pause: async (ms) => void pauses.push(ms) });
  return { reader, pauses };
}

const members = (ids: string[], cursor = ''): Canned => ({
  body: { ok: true, members: ids, response_metadata: { next_cursor: cursor } },
});

/** A fetch that answers only when its signal ends, as a silent server does. */
const hang: typeof fetch = (_url, init) =>
  new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));

describe('Slack readers', () => {
  it('reads each page in order and waits after each', async () => {
    const { reader, pauses } = slack(members(['U1'], 'a'), members(['U2'], 'b'), members(['U3']));
    expect(await reader.channelMembers('C1')).toEqual(['U1', 'U2', 'U3']);
    expect(pauses).toEqual([650, 650, 650]);
  });

  it.each<[string, Canned, string]>([
    ['an HTTP 500', { status: 500 }, 'HTTP 500'],
    ['a refusal', { body: { ok: false, error: 'ratelimited' } }, 'ratelimited'],
    ['no list', { body: { ok: true } }, 'gave no members list'],
    ['the first cursor again', members(['U2'], 'a'), 'the same page twice'],
  ])('rejects, with no list, when page 2 is %s', async (_name, second, text) => {
    const { reader } = slack(members(['U1'], 'a'), second);
    await expect(reader.channelMembers('C1')).rejects.toThrow(text);
  });

  it('waits out a 429 that asks for 30 seconds and reads the whole list', async () => {
    vi.useFakeTimers();
    const limited = { status: 429, headers: { 'retry-after': '30' } };
    const { reader } = slack(members(['U1'], 'a'), limited, members(['U2']));
    const read = expect(reader.channelMembers('C1')).resolves.toEqual(['U1', 'U2']);
    await vi.advanceTimersByTimeAsync(30_000);
    await read;
    vi.useRealTimers();
  });

  const base = { id: 'U1', team_id: 'T1', profile: { email: 'a@example.com' } };
  const plain = { id: 'U1', kind: 'member', email: 'a@example.com', emailConfirmed: undefined };

  it.each<[string, Record<string, JsonValue>, object]>([
    ['a member', {}, {}],
    ['a bot', { is_bot: true }, { kind: 'bot' }],
    ['Slackbot', { id: 'USLACKBOT', is_bot: false }, { id: 'USLACKBOT', kind: 'bot' }],
    ['a deleted account', { deleted: true }, { kind: 'deleted' }],
    ['a stranger', { is_stranger: true }, { kind: 'external' }],
    ['an account of another team', { team_id: 'T2' }, { kind: 'external' }],
    ['a confirmed email', { is_email_confirmed: true }, { emailConfirmed: true }],
    ['an unconfirmed email', { is_email_confirmed: false }, { emailConfirmed: false }],
    ['no email', { profile: {} }, { email: undefined }],
  ])('describes %s', async (_name, fields, expected) => {
    const { reader } = slack(
      { body: { ok: true, team_id: 'T1' } },
      { body: { ok: true, members: [{ ...base, ...fields }] } },
    );
    expect(await reader.accounts()).toEqual({ teamId: 'T1', accounts: [{ ...plain, ...expected }] });
  });

  it('keeps a token with a line break out of the error', async () => {
    const read = slackAccessReader('xoxb-1\nrest', { fetchImpl: hang }).channelMembers('C1');
    await expect(read).rejects.toThrow(/^The Slack token has characters a header cannot carry$/);
  });

  it('names the missing permission', async () => {
    const { reader } = slack({ body: { ok: false, error: 'missing_scope', needed: 'users:read.email' } });
    await expect(reader.accounts()).rejects.toThrow('slack: missing_scope (needs users:read.email)');
  });

  it('lists private channels with the scope of their captures', async () => {
    const { reader, pauses } = slack({ body: { ok: true, channels: [{ id: 'C1', name: 'pay' }] } });
    expect(await reader.privateChannels()).toEqual([{ id: 'C1', name: 'pay', scope: 'slack:private:C1' }]);
    expect(pauses).toEqual([1300]);
  });
});

const person = (id: number, login: string, extra: Record<string, JsonValue> = {}): JsonValue => ({
  id,
  login,
  type: 'User',
  permissions: { pull: true },
  ...extra,
});

let close: (() => void) | undefined;

afterEach(() => {
  close?.();
  close = undefined;
  vi.unstubAllGlobals();
});

/** A GitHub that answers the two collaborator pages and the repository call. */
async function github(replies: { page1?: Canned; page2?: Canned; repo?: Canned; loops?: boolean } = {}) {
  let url = '';
  const server = createServer((req, res) => {
    const path = req.url ?? '';
    const next = { link: `<${url}${path}&page=2>; rel="next"` };
    const first = { body: [person(1, 'ann'), person(2, 'bo', { permissions: { pull: false } })], headers: next };
    const again = { link: `<${url}${path}>; rel="next"` };
    const second = { body: [person(3, 'ci', { type: 'Bot' }), person(4, 'di')], headers: replies.loops ? again : {} };
    const reply: Canned = !path.includes('/collaborators')
      ? (replies.repo ?? { body: { id: 7, full_name: 'Acme/Payments' } })
      : path.includes('page=2&') || path.endsWith('page=2')
        ? (replies.page2 ?? second)
        : (replies.page1 ?? first);
    res.writeHead(reply.status ?? 200, reply.headers).end(JSON.stringify(reply.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  // SAFETY: a server listening on TCP reports an AddressInfo.
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
  const site = { host: undefined, apiBase: url, ownsBareRefs: false };
  return githubRepoAccessReader({ repoFullName: 'acme/payments', site, tokenSource: staticTokenSource('t') });
}

describe('GitHub reader', () => {
  it('gives the people who can read, under the name the repository has now', async () => {
    const read = await github();
    expect(await read()).toEqual({
      repoId: 7,
      repoFullName: 'Acme/Payments',
      scope: 'github:private:Acme/Payments',
      people: [
        { id: 1, login: 'ann' },
        { id: 4, login: 'di' },
      ],
    });
  });

  const elsewhere = { link: '<https://other.example/x>; rel="next"' };

  it.each<[string, Parameters<typeof github>[0], string]>([
    ['a rate limit', { page2: { status: 403, headers: { 'x-ratelimit-remaining': '0' } } }, 'rate limit reached'],
    ['a 404', { page1: { status: 404 } }, 'cannot read who sees acme/payments'],
    ['a moved repository', { repo: { status: 301 } }, 'acme/payments was renamed or moved'],
    ['a next link to another host', { page1: { body: [], headers: elsewhere } }, 'reading stopped'],
    ['a page that links to itself', { loops: true }, 'the same page twice'],
    [
      'a person with no permissions',
      { page1: { body: [{ id: 1, login: 'ann', type: 'User' }] } },
      'no read permission',
    ],
    ['a person with no login', { page1: { body: [person(1, 'ann', { login: null })] } }, 'no id, login or type'],
  ])('rejects, with no list, on %s', async (_name, replies, text) => {
    const read = await github(replies);
    await expect(read()).rejects.toThrow(text);
  });
});

async function endsAtOnce(read: (signal: AbortSignal) => Promise<object>): Promise<void> {
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 100);
  const started = Date.now();
  await expect(read(stop.signal)).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(1000);
}

function appEnv(installationId: string): void {
  const file = join(makeRoot('source-access-key'), 'app.pem');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  vi.stubEnv('GITHUB_APP_ID', '1');
  vi.stubEnv('GITHUB_APP_PRIVATE_KEY_FILE', file);
  vi.stubEnv('GITHUB_APP_INSTALLATION_ID', installationId);
}

function noGitHubEnv(): void {
  for (const name of ['TOKEN', 'APP_ID', 'APP_PRIVATE_KEY_FILE', 'APP_INSTALLATION_ID', 'ENTERPRISE_URL']) {
    vi.stubEnv(`GITHUB_${name}`, '');
  }
}

const fromEnv = (signal: AbortSignal) => githubRepoAccessFromEnv('acme/payments', signal)();

describe('a signal that ends', () => {
  it('ends a Slack page that never comes', async () => {
    await endsAtOnce((signal) => slackAccessReader('t', { fetchImpl: hang, signal }).channelMembers('C1'));
  });

  it('ends a Slack wait', async () => {
    const replies: JsonValue[] = [
      { ok: true, team_id: 'T1' },
      { ok: true, members: [] },
    ];
    const fetchImpl: typeof fetch = async () => json({ body: replies.shift() });
    await endsAtOnce((signal) => slackAccessReader('t', { fetchImpl, signal }).accounts());
  });

  it.each<[string, () => void]>([
    ['a GitHub page', () => vi.stubEnv('GITHUB_TOKEN', 't')],
    ['an App token request', () => appEnv('42')],
    ['an App installation lookup', () => appEnv('')],
  ])('ends %s that never comes', async (_name, setUp) => {
    noGitHubEnv();
    setUp();
    vi.stubGlobal('fetch', hang);
    await endsAtOnce(fromEnv);
  });
});

describe('what a host asks', () => {
  it('says which credential to set', async () => {
    noGitHubEnv();
    await expect(githubRepoAccessFromEnv('acme/payments')()).rejects.toThrow(
      'GITHUB_TOKEN is not set. Set a personal access token that can read the repository',
    );
  });

  it('says where the captures of a source land', async () => {
    const root = makeRoot('source-tenant');
    const store = sqliteStore(root);
    const query = { connector: 'slack', teamId: 'T1' } as const;
    const fallback = { hostTenant: 'default', allowUnknown: false };
    expect(await connectorTenant(store, query, fallback)).toBe('default');
    onHandle(root, (db) =>
      db
        .prepare('INSERT INTO slack_workspaces (team_id, tenant_id, added_at) VALUES (?, ?, ?)')
        .run('T2', 'other', new Date().toISOString()),
    );
    expect(await connectorTenant(store, query, fallback)).toBeNull();
  });
});
