// A Slack or GitHub text that was edited or deleted at its source stays hidden, and `hippo inspect` still tells the
// day, the actor, the replacement and the reason.
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { JsonObject } from '../../src/base/util/json.js';
import { serve, type ServerHandle } from '../../src/server.js';
import { defaultHeaders, postWebhook, SECRET as GITHUB_SECRET } from '../_helpers/github-webhook-route.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { runCliOut } from '../_helpers/run-cli-as.js';

const SLACK_SECRET = 'retired-slack-secret';
const OLD = 'the alder export writes parquet files each night';
const NEW = 'the alder export writes csv files each night';
const TS = '1700000000.000100';
const SLACK_REF = `slack://T1/C1/${TS}`;
const REPO_REF = 'github://birch/reports';
const DAY = /^Retired on: +\d{4}-\d{2}-\d{2} \(\d{2}:\d{2}:\d{2} UTC\)$/m;

let base = '';
let root = '';
let handle: ServerHandle;
let stamp = Math.floor(Date.now() / 1000);

beforeEach(async () => {
  ({ base, root } = makeStore('retired-source'));
  vi.stubEnv('HIPPO_HOME', makeRoot('retired-source-no-global', { init: false }));
  vi.stubEnv('HIPPO_TENANT', undefined);
  vi.stubEnv('HIPPO_SESSION_ID', undefined);
  vi.stubEnv('SLACK_SIGNING_SECRET', SLACK_SECRET);
  vi.stubEnv('GITHUB_WEBHOOK_SECRET', GITHUB_SECRET);
  handle = await serve({ hippoRoot: root, host: '127.0.0.1', port: 0 });
});

afterEach(async () => {
  await handle.stop();
});

async function slack(eventId: string, event: JsonObject): Promise<void> {
  const raw = JSON.stringify({
    type: 'event_callback',
    team_id: 'T1',
    event_id: eventId,
    event_time: 1_700_000_000,
    event: { type: 'message', channel: 'C1', channel_type: 'channel', user: 'U1', ...event },
  });
  const ts = String(stamp--);
  const signature = `v0=${createHmac('sha256', SLACK_SECRET).update(`v0:${ts}:${raw}`).digest('hex')}`;
  const headers = { 'x-slack-request-timestamp': ts, 'x-slack-signature': signature };
  const res = await fetch(`${handle.url}/v1/connectors/slack/events`, { method: 'POST', headers, body: raw });
  expect(res.status).toBe(200);
}

let delivery = 0;

async function github(eventName: string, body: JsonObject): Promise<void> {
  const repository = { full_name: 'birch/reports', private: false, owner: { login: 'birch' }, name: 'reports' };
  const raw = JSON.stringify({
    ...body,
    repository,
    sender: { login: 'alice', id: 1 },
    installation: { id: 99 },
  });
  const res = await postWebhook(handle.port, raw, defaultHeaders(raw, eventName, `d-${++delivery}`));
  expect(res.status).toBe(200);
}

const person = { user: { login: 'alice', id: 1 }, author_association: 'MEMBER' };

const issue = (action: string, number: number, body: string, minute: number) =>
  github('issues', {
    action,
    issue: { number, title: 'Export', body, updated_at: `2026-01-01T00:0${minute}:00Z`, ...person },
  });

const comment = (action: string, body: string) =>
  github('issue_comment', {
    action,
    issue: { number: 7 },
    comment: { id: 999, body, updated_at: '2026-01-01T00:00:30Z', ...person },
  });

/** The id of the raw row that stands at `ref`. */
const rowAt = (ref: string): string =>
  loadAllEntries(root, 'default').find((row) => row.kind === 'raw' && row.artifactRef === ref)!.id;

const inspect = (id: string) => runCliOut(['inspect', id], { cwd: base });

interface Gone {
  readonly old: string;
  readonly how: 'edited' | 'deleted';
  readonly replacedBy: string;
}

const WAYS: ReadonlyArray<readonly [string, () => Promise<Gone>]> = [
  [
    'a Slack edit',
    async () => {
      await slack('Ev1', { text: OLD, ts: TS });
      const old = rowAt(SLACK_REF);
      const message = {
        type: 'message',
        user: 'U1',
        text: NEW,
        ts: TS,
        edited: { user: 'U1', ts: '1700000100.000100' },
      };
      await slack('Ev2', { subtype: 'message_changed', ts: '1700000200.000100', message });
      return { old, how: 'edited', replacedBy: rowAt(SLACK_REF) };
    },
  ],
  [
    'a Slack delete',
    async () => {
      await slack('Ev1', { text: OLD, ts: TS });
      const old = rowAt(SLACK_REF);
      await slack('Ev2', { subtype: 'message_deleted', deleted_ts: TS, ts: '1700000500.000100' });
      return { old, how: 'deleted', replacedBy: 'nothing, it was deleted' };
    },
  ],
  [
    'a GitHub edit',
    async () => {
      await issue('opened', 7, OLD, 1);
      const old = rowAt(`${REPO_REF}/issue/7`);
      await issue('edited', 7, NEW, 2);
      return { old, how: 'edited', replacedBy: rowAt(`${REPO_REF}/issue/7`) };
    },
  ],
  [
    'a GitHub delete',
    async () => {
      await issue('opened', 7, OLD, 1);
      const old = rowAt(`${REPO_REF}/issue/7`);
      await issue('deleted', 7, OLD, 2);
      return { old, how: 'deleted', replacedBy: 'nothing, it was deleted' };
    },
  ],
];

it.each(WAYS)('after %s, inspect hides the old text and tells the rest', async (_way, retire) => {
  const { old, how, replacedBy } = await retire();

  const shown = await inspect(old);

  expect(shown).not.toContain(OLD);
  expect({
    text: shown.includes(`Text:             hidden: it was ${how} at its source`),
    date: DAY.test(shown),
    replacement: shown.includes(`Replaced by:      ${replacedBy}`),
    reason: shown.includes(`Why:              ${how} at its source (source_${how}:`),
    actor: /^Retired by: +connector:/m.test(shown),
  }).toEqual({ text: true, date: true, replacement: true, reason: true, actor: true });
});

it('an edited issue names its own new text, not that of another issue or of its comment', async () => {
  await issue('opened', 7, OLD, 1);
  const old = rowAt(`${REPO_REF}/issue/7`);
  await issue('opened', 70, 'the birch export runs on friday', 1);
  await comment('created', 'the cedar export runs on monday');
  await issue('edited', 7, NEW, 2);

  expect(await inspect(old)).toContain(`Replaced by:      ${rowAt(`${REPO_REF}/issue/7`)}`);
});
