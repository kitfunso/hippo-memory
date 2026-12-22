// A signed delivery about who can read a source calls the host's hook once, in place of parking it.
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { log } from '../../src/base/util/log.js';
import { serve, type ServerHandle, type ServeOptions } from '../../src/server.js';
import { listDlq } from '../../src/surface/connectors/dlq.js';
import { githubDlq } from '../../src/surface/connectors/github/dlq.js';
import { slackDlq } from '../../src/surface/connectors/slack/dlq.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { defaultHeaders, postWebhook, SECRET } from '../_helpers/github-webhook-route.js';
import { makeRoot } from '../_helpers/make-root.js';
import { waitFor } from '../_helpers/wait-for.js';

let root: string;
let handle: ServerHandle | undefined;

beforeEach(() => {
  root = makeRoot('source-access');
  vi.stubEnv('SLACK_SIGNING_SECRET', SECRET);
  vi.stubEnv('GITHUB_WEBHOOK_SECRET', SECRET);
});

afterEach(async () => {
  await handle?.stop();
  vi.restoreAllMocks();
});

async function start(onSourceAccessChange?: ServeOptions['onSourceAccessChange']): Promise<ServerHandle> {
  handle = await serve({ hippoRoot: root, host: '127.0.0.1', port: 0, onSourceAccessChange });
  return handle;
}

const LEFT = JSON.stringify({
  type: 'event_callback',
  team_id: 'T1',
  event_id: 'Ev1',
  event_time: 1_700_000_000,
  event: { type: 'member_left_channel', channel: 'C1', user: 'U1' },
});

async function slack({ url }: ServerHandle, ts: string, secret = SECRET) {
  const signature = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${LEFT}`).digest('hex')}`;
  const headers = { 'x-slack-request-timestamp': ts, 'x-slack-signature': signature };
  const res = await fetch(`${url}/v1/connectors/slack/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: LEFT,
  });
  return { status: res.status, body: await res.json() };
}

const MEMBERSHIP = JSON.stringify({ action: 'removed', member: { login: 'alice' }, organization: { login: 'acme' } });
const MEMBER = JSON.stringify({ action: 'removed', repository: { full_name: 'acme/repo' } });

async function github({ port }: ServerHandle, event: string, body: string, id = `d-${event}`) {
  const res = await postWebhook(port, body, defaultHeaders(body, event, id));
  return { status: res.status, body: await res.json() };
}

const now = () => String(Math.floor(Date.now() / 1000));
const slackRows = () => listDlq(slackDlq, sqliteStore(root), { tenantId: 'default' });
const githubRows = () => listDlq(githubDlq, sqliteStore(root), { tenantId: 'default' });
const ACCESS = { status: 200, body: { ok: true, status: 'access' } };
/** The host hears after the sender has its answer, so a check right after the answer can be early. */
const told = (tell: Mock, calls: number) => waitFor(() => tell.mock.calls.length === calls);
const PARKED = { status: 200, body: { ok: true, status: 'dlq' } };

describe('source access changes', () => {
  it('tells the host once for a signed Slack leave, however often it is sent', async () => {
    const tell = vi.fn();
    const server = await start(tell);
    const ts = now();
    expect(await slack(server, ts)).toEqual(ACCESS);
    expect(await slack(server, ts)).toEqual({ status: 200, body: { ok: true, status: 'duplicate' } });
    await told(tell, 1);
    expect(tell.mock.calls).toEqual([[{ tenantId: 'default', connector: 'slack', source: 'C1' }]]);
    expect(await slackRows()).toEqual([]);
  });

  it('tells the host the repository a GitHub delivery names, or null', async () => {
    const tell = vi.fn();
    const server = await start(tell);
    expect(await github(server, 'membership', MEMBERSHIP)).toEqual(ACCESS);
    expect(await github(server, 'member', MEMBER)).toEqual(ACCESS);
    await told(tell, 2);
    expect(tell.mock.calls.map(([change]) => change)).toEqual([
      { tenantId: 'default', connector: 'github', source: null },
      { tenantId: 'default', connector: 'github', source: 'acme/repo' },
    ]);
    expect(await githubRows()).toEqual([]);
  });

  it('tells the host again for a new GitHub event with the same bytes, and once for each delivery', async () => {
    const tell = vi.fn();
    const server = await start(tell);
    expect(await github(server, 'membership', MEMBERSHIP, 'd-1')).toEqual(ACCESS);
    expect(await github(server, 'membership', MEMBERSHIP, 'd-2')).toEqual(ACCESS);
    expect((await github(server, 'membership', MEMBERSHIP, 'd-2')).status).toBe(409);
    await told(tell, 2);
  });

  it('parks the same events when the host set no hook', async () => {
    const server = await start();
    expect(await slack(server, now())).toEqual(PARKED);
    expect(await github(server, 'membership', MEMBERSHIP)).toEqual(PARKED);
    expect(await github(server, 'member', MEMBER)).toEqual(PARKED);
    expect((await slackRows()).map((r) => r.error)).toEqual(['unhandled event type: member_left_channel']);
    const errors = (await githubRows()).map((r) => r.error).sort();
    expect(errors).toEqual(['unhandled event: member', 'unhandled event: membership']);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('host fault');
      },
    ],
    ['rejects', () => Promise.reject(new Error('host fault'))],
  ])('answers the sender and warns once when the hook %s', async (_name, hook) => {
    const warn = vi.spyOn(log, 'warn');
    const server = await start(hook);
    expect(await slack(server, now())).toEqual(ACCESS);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
  });

  it('tells nothing for a wrong signature', async () => {
    const tell = vi.fn();
    const server = await start(tell);
    expect((await slack(server, now(), 'wrong-secret')).status).toBe(401);
    const headers = { ...defaultHeaders(MEMBER, 'member', 'd-bad'), 'x-hub-signature-256': `sha256=${'0'.repeat(64)}` };
    expect((await postWebhook(server.port, MEMBER, headers)).status).toBe(401);
    expect(tell).not.toHaveBeenCalled();
  });
});
