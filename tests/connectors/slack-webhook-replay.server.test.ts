// A captured Slack request stays signed for five minutes, so the route answers its second copy without acting on it.
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serve, type ServerHandle } from '../../src/server.js';
import { listDlq } from '../../src/surface/connectors/dlq.js';
import { slackDlq } from '../../src/surface/connectors/slack/dlq.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { breakWritesAndFreeing, holdCount, mendWritesAndFreeing } from '../_helpers/delivery-hold-triggers.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { arr, both, forAll, int } from '../_helpers/property.js';

interface Reply {
  status: number;
  body: JsonValue;
}

const SECRET = 'replay-window-secret';
// Not an event envelope, so each accepted copy parks one DLQ row under the default tenant.
const BODY = '{"type":"not_an_envelope"}';

let root: string;
let handle: ServerHandle;

beforeEach(async () => {
  root = makeRoot('slack-replay');
  vi.stubEnv('SLACK_SIGNING_SECRET', SECRET);
  handle = await serve({ hippoRoot: root, host: '127.0.0.1', port: 0 });
});

afterEach(async () => {
  await handle.stop();
});

const signatureOf = (ts: string, body: string): string =>
  `v0=${createHmac('sha256', SECRET).update(`v0:${ts}:${body}`).digest('hex')}`;

async function post(ts: string, body: string = BODY): Promise<Reply> {
  const signature = signatureOf(ts, body);
  const res = await fetch(`${handle.url}/v1/connectors/slack/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': ts, 'x-slack-signature': signature },
    body,
  });
  return { status: res.status, body: await res.json() };
}

const envelope = (eventId: string, event: JsonValue): string =>
  JSON.stringify({ type: 'event_callback', team_id: 'T1', event_id: eventId, event_time: 1_700_000_000, event });

describe('POST /v1/connectors/slack/events replay', () => {
  it('answers a second copy of a signed request as a duplicate and parks nothing more', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    expect(await post(ts)).toEqual({ status: 200, body: { ok: true, status: 'dlq' } });
    expect(await post(ts)).toEqual({ status: 200, body: { ok: true, status: 'duplicate' } });
    expect(await listDlq(slackDlq, sqliteStore(root), { tenantId: 'default' })).toHaveLength(1);
  });

  it('acts on the first copy of each signed request and answers every later copy as a duplicate', async () => {
    const now = Math.floor(Date.now() / 1000);
    const parked = async () => (await listDlq(slackDlq, sqliteStore(root), { tenantId: 'default' })).length;
    let run = 0;
    await forAll(0x4703, 4, arr(both(int(0, 2), int(0, 1)), 1, 4), async (sends) => {
      const nonce = run++;
      const before = await parked();
      const sent = new Set<string>();
      const replies: Reply[] = [];
      const expected: Reply[] = [];
      for (const [back, kind] of sends) {
        const copy = `${back}:${kind}`;
        replies.push(await post(String(now - back), JSON.stringify({ type: 'not_an_envelope', nonce, kind })));
        expected.push({ status: 200, body: { ok: true, status: sent.has(copy) ? 'duplicate' : 'dlq' } });
        sent.add(copy);
      }
      expect({ replies, parked: (await parked()) - before }).toEqual({ replies: expected, parked: sent.size });
    });
  });

  it('refuses the second copy after the server restarts, since the hold lives in the store', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    expect(await post(ts)).toEqual({ status: 200, body: { ok: true, status: 'dlq' } });
    await handle.stop();
    handle = await serve({ hippoRoot: root, host: '127.0.0.1', port: 0 });
    expect(await post(ts)).toEqual({ status: 200, body: { ok: true, status: 'duplicate' } });
    expect(await listDlq(slackDlq, sqliteStore(root), { tenantId: 'default' })).toHaveLength(1);
  });

  it('frees the hold when routing fails, so the retry is tried again and not answered as a duplicate', async () => {
    const db = openHippoDb(root);
    try {
      db.exec('DROP TABLE slack_dlq');
    } finally {
      closeHippoDb(db);
    }
    const ts = String(Math.floor(Date.now() / 1000));
    const first = await post(ts);
    const second = await post(ts);

    expect(first.body).not.toEqual({ ok: true, status: 'duplicate' });
    expect(second.body).not.toEqual({ ok: true, status: 'duplicate' });
    expect(second.status).toBe(first.status);
  });

  it('takes the same body under a new timestamp, since Slack signs each send afresh', async () => {
    const now = Math.floor(Date.now() / 1000);
    expect(await post(String(now - 1))).toEqual({ status: 200, body: { ok: true, status: 'dlq' } });
    expect(await post(String(now))).toEqual({ status: 200, body: { ok: true, status: 'dlq' } });
    expect(await listDlq(slackDlq, sqliteStore(root), { tenantId: 'default' })).toHaveLength(2);
  });

  it('holds nothing when the park fails, even if the hold could not be freed, so the retry is parked', async () => {
    breakWritesAndFreeing(root, 'slack_dlq');
    const ts = String(Math.floor(Date.now() / 1000));
    expect((await post(ts)).status).toBe(500);
    expect(holdCount(root, 'slack:%')).toBe(0);

    mendWritesAndFreeing(root, 'slack_dlq');
    expect(await post(ts)).toEqual({ status: 200, body: { ok: true, status: 'dlq' } });
    expect(await listDlq(slackDlq, sqliteStore(root), { tenantId: 'default' })).toHaveLength(1);
  });

  it('holds nothing when the archive of a deleted message fails, so the retry archives it', async () => {
    const message = envelope('Ev_m', {
      type: 'message',
      channel: 'C1',
      channel_type: 'channel',
      user: 'U1',
      text: 'outage at noon',
      ts: '1700000000.000100',
    });
    const deletion = envelope('Ev_d', {
      type: 'message',
      subtype: 'message_deleted',
      channel: 'C1',
      deleted_ts: '1700000000.000100',
      ts: '1700000500.000100',
    });
    const rawRows = () =>
      loadAllEntries(root, 'default').filter((e) => e.kind === 'raw' && e.artifactRef?.startsWith('slack://'));
    const ts = String(Math.floor(Date.now() / 1000));
    expect((await post(ts, message)).body).toMatchObject({ ok: true, status: 'ingested' });

    breakWritesAndFreeing(root, 'slack_event_log');
    expect((await post(ts, deletion)).status).toBe(500);
    expect(holdCount(root, 'slack:%')).toBe(1);
    expect(rawRows()).toHaveLength(1);

    mendWritesAndFreeing(root, 'slack_event_log');
    expect(await post(ts, deletion)).toEqual({ status: 200, body: { ok: true, status: 'archived' } });
    expect(rawRows()).toHaveLength(0);
    expect(holdCount(root, `slack:${signatureOf(ts, deletion)}`)).toBe(1);
  });

  it('holds the key of a delivery whose message has no text, logged with no memory', async () => {
    const empty = envelope('Ev_e', {
      type: 'message',
      channel: 'C1',
      channel_type: 'channel',
      user: 'U1',
      text: '',
      ts: '1700000000.000200',
    });
    const ts = String(Math.floor(Date.now() / 1000));
    expect((await post(ts, empty)).body).toMatchObject({ ok: true, status: 'skipped' });
    expect(holdCount(root, `slack:${signatureOf(ts, empty)}`)).toBe(1);
    expect(await post(ts, empty)).toEqual({ status: 200, body: { ok: true, status: 'duplicate' } });
  });

  it('holds the key of a deletion whose message was never stored', async () => {
    const deletion = envelope('Ev_n', {
      type: 'message',
      subtype: 'message_deleted',
      channel: 'C1',
      deleted_ts: '1700000000.000300',
      ts: '1700000500.000300',
    });
    const ts = String(Math.floor(Date.now() / 1000));
    expect((await post(ts, deletion)).body).toMatchObject({ ok: true, status: 'not_found' });
    expect(holdCount(root, `slack:${signatureOf(ts, deletion)}`)).toBe(1);
    expect(await post(ts, deletion)).toEqual({ status: 200, body: { ok: true, status: 'duplicate' } });
  });

  it('holds a delivery that writes nothing, so a url_verification posted twice is answered once', async () => {
    const challenge = JSON.stringify({ type: 'url_verification', challenge: 'abc123' });
    const ts = String(Math.floor(Date.now() / 1000));
    expect(await post(ts, challenge)).toEqual({ status: 200, body: { challenge: 'abc123' } });
    expect(await post(ts, challenge)).toEqual({ status: 200, body: { ok: true, status: 'duplicate' } });
  });
});
