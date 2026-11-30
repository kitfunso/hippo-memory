import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serve, type ServerHandle } from '../../src/server.js';
import { sqliteStore } from '../../src/store/sqlite/store.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { holdCount, rowCount } from '../_helpers/delivery-hold-triggers.js';
import { SECRET, defaultHeaders, postWebhook } from '../_helpers/github-webhook-route.js';
import type { JsonValue } from '../../src/base/util/json.js';

const SLACK_SECRET = 'replay-without-held-writes-secret';

let root: string;
let handle: ServerHandle;

async function serveWithoutHeldWrites(): Promise<ServerHandle> {
  const { heldWrites: _heldWrites, ...store } = sqliteStore(root);
  return serve({ hippoRoot: root, host: '127.0.0.1', port: 0, store });
}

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
    const body = JSON.stringify({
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
    const ts = String(Math.floor(Date.now() / 1000));
    const post = async (): Promise<{ status: number; body: JsonValue }> => {
      const signature = `v0=${createHmac('sha256', SLACK_SECRET).update(`v0:${ts}:${body}`).digest('hex')}`;
      const res = await fetch(`${handle.url}/v1/connectors/slack/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-slack-request-timestamp': ts,
          'x-slack-signature': signature,
        },
        body,
      });
      return { status: res.status, body: await res.json() };
    };
    expect((await post()).body).toMatchObject({ ok: true, status: 'ingested' });
    expect(await post()).toEqual({ status: 200, body: { ok: true, status: 'duplicate' } });
    const rows = loadAllEntries(root, 'default').filter(
      (e) => e.kind === 'raw' && e.artifactRef?.startsWith('slack://'),
    );
    expect([rows.length, rowCount(root, 'slack_event_log')]).toEqual([1, 1]);
    expect(holdCount(root, 'slack:%')).toBe(1);
  });
});
