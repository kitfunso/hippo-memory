import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serve, type ServerHandle } from '../../src/server.js';
import { sqliteStore } from '../../src/store/sqlite/store.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { breakWrites, holdCount, mendWrites, rowCount } from '../_helpers/delivery-hold-triggers.js';
import { SECRET, defaultHeaders, issueBody, postWebhook } from '../_helpers/github-webhook-route.js';
import type { JsonValue } from '../../src/base/util/json.js';

const SLACK_SECRET = 'replay-without-held-writes-secret';

let root: string;
let handle: ServerHandle;

async function serveWithoutHeldWrites(): Promise<ServerHandle> {
  const { heldWrites: _heldWrites, ...store } = sqliteStore(root);
  return serve({ hippoRoot: root, host: '127.0.0.1', port: 0, store });
}

const SLACK_BODY = JSON.stringify({
  type: 'event_callback',
  team_id: 'T1',
  event_id: 'Ev_nh',
  event_time: 1_700_000_000,
  event: {
    type: 'message',
    channel: 'C1',
    channel_type: 'channel',
    user: 'U1',
    text: 'outage at noon',
    ts: '1700000000.000100',
  },
});

const SLACK_TS = String(Math.floor(Date.now() / 1000));

async function postSlack(): Promise<{ status: number; body: JsonValue }> {
  const signature = `v0=${createHmac('sha256', SLACK_SECRET).update(`v0:${SLACK_TS}:${SLACK_BODY}`).digest('hex')}`;
  const res = await fetch(`${handle.url}/v1/connectors/slack/events`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': SLACK_TS,
      'x-slack-signature': signature,
    },
    body: SLACK_BODY,
  });
  return { status: res.status, body: await res.json() };
}

const slackRows = () =>
  loadAllEntries(root, 'default').filter((e) => e.kind === 'raw' && e.artifactRef?.startsWith('slack://'));

beforeEach(async () => {
  root = makeRoot('delivery-hold-without-held-writes');
  vi.stubEnv('GITHUB_WEBHOOK_SECRET', SECRET);
  vi.stubEnv('SLACK_SIGNING_SECRET', SLACK_SECRET);
  handle = await serveWithoutHeldWrites();
});

afterEach(async () => {
  await handle.stop();
  vi.unstubAllEnvs();
});

describe('a store with no heldWrites takes each delivery hold with claimDelivery before it writes', () => {
  it('answers a GitHub delivery parked in the dead-letter queue and posted twice with 409 and parks one row', async () => {
    const body = 'not-json';
    const first = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-nh-a'));
    expect({ status: first.status, body: await first.json() }).toEqual({
      status: 200,
      body: { ok: true, status: 'dlq' },
    });
    const second = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-nh-b'));
    expect({ status: second.status, body: await second.json() }).toEqual({
      status: 409,
      body: { error: 'duplicate X-GitHub-Delivery' },
    });
    expect([rowCount(root, 'github_dlq'), rowCount(root, 'github_event_log')]).toEqual([1, 0]);
    expect(holdCount(root, 'github:%')).toBe(1);
  });

  it('answers a Slack message posted twice with 200 duplicate and stores one row', async () => {
    expect((await postSlack()).body).toMatchObject({ ok: true, status: 'ingested' });
    expect(await postSlack()).toEqual({ status: 200, body: { ok: true, status: 'duplicate' } });
    expect([slackRows().length, rowCount(root, 'slack_event_log')]).toEqual([1, 1]);
    expect(holdCount(root, 'slack:%')).toBe(1);
  });
});

describe('a store with no heldWrites frees the hold of a failed write, so the retry lands', () => {
  it('answers a GitHub delivery whose write fails with 500, then stores its row when posted again', async () => {
    const body = issueBody({ number: 61 });
    const rows = () =>
      loadAllEntries(root, 'default').filter(
        (e) => e.kind === 'raw' && e.artifactRef === 'github://acme/repo/issue/61',
      );
    breakWrites(root, 'github_event_log');
    expect((await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-nh-c'))).status).toBe(500);
    expect([rows().length, holdCount(root, 'github:%')]).toEqual([0, 0]);

    mendWrites(root, 'github_event_log');
    const again = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-nh-d'));
    expect({ status: again.status, body: await again.json() }).toMatchObject({
      status: 200,
      body: { ok: true, status: 'ingested' },
    });
    expect([rows().length, holdCount(root, 'github:%')]).toEqual([1, 1]);
  });

  it('answers a Slack message whose write fails with 500, then stores its row when posted again', async () => {
    breakWrites(root, 'slack_event_log');
    expect((await postSlack()).status).toBe(500);
    expect([slackRows().length, holdCount(root, 'slack:%')]).toEqual([0, 0]);

    mendWrites(root, 'slack_event_log');
    expect(await postSlack()).toMatchObject({ status: 200, body: { ok: true, status: 'ingested' } });
    expect([slackRows().length, holdCount(root, 'slack:%')]).toEqual([1, 1]);
  });
});

describe('a store with no heldWrites keeps the hold of a delivery whose value was refused', () => {
  const refuse = (value: string) =>
    sqliteStore(root).rejections.apply({
      tenantId: 'default',
      actor: 'tester',
      reason: 'wrong',
      ownScope: null,
      value,
    });

  it('answers a Slack message carrying a refused value with 200 skipped, holds its key and answers its copy duplicate', async () => {
    await refuse('outage at noon');
    expect(await postSlack()).toMatchObject({ status: 200, body: { ok: true, status: 'skipped' } });
    expect([slackRows().length, rowCount(root, 'slack_event_log'), holdCount(root, 'slack:%')]).toEqual([0, 1, 1]);
    expect(await postSlack()).toEqual({ status: 200, body: { ok: true, status: 'duplicate' } });
    expect([rowCount(root, 'slack_event_log'), holdCount(root, 'slack:%')]).toEqual([1, 1]);
  });

  it('answers a GitHub issue carrying a refused value with 200, holds its key and answers its copy 409', async () => {
    await refuse('Bug broken');
    const body = issueBody({ number: 62 });
    const first = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-nh-e'));
    expect({ status: first.status, body: await first.json() }).toMatchObject({
      status: 200,
      body: { ok: true, status: 'skipped' },
    });
    expect([rowCount(root, 'github_event_log'), holdCount(root, 'github:%')]).toEqual([1, 1]);
    const again = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-nh-f'));
    expect({ status: again.status, body: await again.json() }).toEqual({
      status: 409,
      body: { error: 'duplicate X-GitHub-Delivery' },
    });
    expect([rowCount(root, 'github_event_log'), holdCount(root, 'github:%')]).toEqual([1, 1]);
  });
});
