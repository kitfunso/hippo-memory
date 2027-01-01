// One Slack message is one live row, however it came in: the import, the live event, an edit, a delete or a replay.
import { createHmac } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import timers from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serve, type ServerHandle } from '../../src/server.js';
import { promote, quarantineApprove, quarantineList, rawArchive, shareToGlobal } from '../../src/api/index.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { createMemory } from '../../src/entry/memory.js';
import { getMetaNumber } from '../../src/db/meta.js';
import { backfillChannel } from '../../src/surface/connectors/slack/backfill.js';
import { replaySlackDlqEntry } from '../../src/surface/connectors/slack/dlq.js';
import { routeMessage } from '../../src/surface/connectors/slack/dispatch.js';
import { messageKey } from '../../src/surface/connectors/slack/ingest.js';
import { messageToRememberOpts } from '../../src/surface/connectors/slack/transform.js';
import type { SlackEventEnvelope, SlackMessageEvent } from '../../src/surface/connectors/slack/types.js';
import { addWorkspace } from '../../src/surface/connectors/slack/workspaces.js';
import { handleCommentDeleted } from '../../src/surface/connectors/github/deletion.js';
import { rememberWithEventLog } from '../../src/surface/connectors/ingest.js';
import { cliConnectorSource } from '../../src/surface/cli/connector-source.js';
import { CliExit } from '../../src/surface/cli/exit.js';
import { runSlack } from '../../src/surface/cli/slack.js';
import { apiCtx, type FullContext } from '../_helpers/api-ctx.js';
import { breakWritesAndFreeing, mendWritesAndFreeing } from '../_helpers/delivery-hold-triggers.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';

const SECRET = 'one-row-secret';
const TS = '1700000000.000100';
const EDIT_TS = '1700000100.000100';

let root: string;
let home: string;
let handle: ServerHandle;
let ctx: FullContext;
// Read once and counted down: "now minus a counter" gives two sends one timestamp when the clock ticks between them.
let nextStamp = Math.floor(Date.now() / 1000);

beforeEach(async () => {
  root = makeRoot('slack-one-row');
  home = makeRoot('slack-one-row-global');
  vi.stubEnv('HIPPO_HOME', home);
  ctx = apiCtx(root, 'default', { subject: 'connector:slack', role: 'admin' });
  vi.stubEnv('SLACK_SIGNING_SECRET', SECRET);
  handle = await serve({ hippoRoot: root, host: '127.0.0.1', port: 0 });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await handle.stop();
});

type Extra = Partial<SlackEventEnvelope>;

const envelope = (eventId: string, event: SlackMessageEvent, extra: Extra = {}): SlackEventEnvelope => ({
  type: 'event_callback',
  team_id: 'T1',
  event_id: eventId,
  event_time: 1_700_000_000,
  event,
  ...extra,
});

const msg = (over: Partial<SlackMessageEvent> = {}): SlackMessageEvent => ({
  type: 'message',
  channel: 'C1',
  channel_type: 'channel',
  user: 'U1',
  text: 'the old words',
  ts: TS,
  ...over,
});

const changed = (text: string, over: Partial<SlackMessageEvent> = {}, channelType: 'channel' | 'group' = 'channel') =>
  msg({
    subtype: 'message_changed',
    channel_type: channelType,
    ts: '1700000200.000100',
    text: undefined,
    message: msg({ text, edited: { user: 'U1', ts: EDIT_TS }, ...over }),
  });

const deleted = (): SlackMessageEvent => msg({ subtype: 'message_deleted', deleted_ts: TS, ts: '1700000500.000100' });

/** A signed delivery; each send has a timestamp of its own, so none is refused as a replayed request. */
async function post(body: SlackEventEnvelope) {
  const raw = JSON.stringify(body);
  const ts = String(nextStamp--);
  const signature = `v0=${createHmac('sha256', SECRET).update(`v0:${ts}:${raw}`).digest('hex')}`;
  const headers = { 'x-slack-request-timestamp': ts, 'x-slack-signature': signature };
  const res = await fetch(`${handle.url}/v1/connectors/slack/events`, { method: 'POST', headers, body: raw });
  // SAFETY: the webhook answers a JSON object, and only `status` is read from it.
  return { code: res.status, body: (await res.json()) as { status?: string } };
}

interface Chan {
  teamId?: string;
  isPrivate?: boolean;
  shared?: boolean;
  into?: FullContext;
}

function importMessages(messages: SlackMessageEvent[], chan: Chan = {}) {
  return backfillChannel(chan.into ?? ctx, {
    teamId: chan.teamId ?? 'T1',
    channelId: 'C1',
    lookupChannel: async (id) => ({ id, is_private: chan.isPrivate === true, is_ext_shared: chan.shared === true }),
    fetcher: async () => ({ messages, next_cursor: null }),
    replies: async () => ({ messages: [], next_cursor: null }),
  });
}

/** A row as an earlier version wrote it, under the key it logged. */
const writeOld = (eventId: string, teamId = 'T1') =>
  rememberWithEventLog(
    ctx,
    { connector: 'slack', eventId },
    messageToRememberOpts({ teamId, channel: { id: 'C1', is_private: false }, message: msg() }),
  );

const rows = (tenant = 'default') =>
  loadAllEntries(root, tenant).filter((e) => e.kind === 'raw' && e.artifactRef?.startsWith('slack://'));
const texts = () => rows().map((r) => r.content);
const held = async () => new Map((await quarantineList(ctx)).map((q) => [q.id, q.reason]));

function mirrorsHolding(text: string): string[] {
  return readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(
    (f) => f.endsWith('.md') && readFileSync(join(root, f), 'utf8').includes(text),
  );
}

function forgotten(): number {
  const db = openHippoDb(root);
  try {
    return getMetaNumber(db, 'total_forgotten');
  } finally {
    closeHippoDb(db);
  }
}

/** Parks an event as a dead letter and replays it, as `hippo slack dlq replay` does. */
async function replay(body: SlackEventEnvelope) {
  const parked = { connector: 'slack' as const, tenantId: 'default', error: 'x', bucket: 'unroutable' as const };
  const id = await ctx.store.connectorEvents.parkDeadLetter({
    ...parked,
    rawPayload: JSON.stringify(body),
    signature: null,
  });
  return replaySlackDlqEntry(ctx, id, { force: true });
}

describe('one Slack message is one live row', () => {
  it('keeps one row for a live event then an import, and for an import then a live event', async () => {
    await post(envelope('Ev1', msg()));
    expect((await importMessages([msg()])).added).toBe(0);
    expect(rows()).toHaveLength(1);

    const later = msg({ ts: '1700000001.000100', text: 'imported first' });
    await importMessages([later]);
    expect((await post(envelope('Ev2', later))).body.status).toBe('duplicate');
    expect(rows()).toHaveLength(2);
  });

  it('knows a row an earlier version logged under event_id, on import and on a resend', async () => {
    await writeOld('Ev_old');
    expect((await importMessages([msg()])).added).toBe(0);
    expect((await post(envelope('Ev_old', msg()))).body.status).toBe('duplicate');
    expect(rows()).toHaveLength(1);
  });

  it('does not double a row imported with no team, and a delete removes it', async () => {
    await writeOld(messageKey('T_UNKNOWN', 'C1', TS), 'T_UNKNOWN');
    await importMessages([msg()]);
    expect(rows().map((r) => r.artifactRef)).toEqual([`slack://T_UNKNOWN/C1/${TS}`]);
    expect((await post(envelope('Ev_d', deleted()))).body).toEqual({ ok: true, status: 'archived' });
    expect(rows()).toHaveLength(0);
  });

  it('does not bring back a row with no team that a person removed', async () => {
    const old = await writeOld(messageKey('T_UNKNOWN', 'C1', TS), 'T_UNKNOWN');
    await rawArchive(ctx, old.memoryId ?? '', 'removed by a person');
    await importMessages([msg()]);
    expect(rows()).toHaveLength(0);
  });

  it.each([
    { kind: 'public', isPrivate: false, type: 'channel' as const },
    { kind: 'private', isPrivate: true, type: 'group' as const },
  ])('replaces the text of an edited imported message and keeps its $kind scope', async ({ isPrivate, type }) => {
    await importMessages([msg()], { isPrivate });
    const before = rows()[0]?.scope;
    await post(envelope('Ev_e', changed('the new words', {}, type)));
    expect(rows().map((r) => [r.content, r.scope])).toEqual([['the new words', before]]);
  });

  it('keeps the new text when Slack sends the same edit under a second event_id', async () => {
    await post(envelope('Ev1', msg()));
    await post(envelope('Ev_e1', changed('the new words')));
    expect((await post(envelope('Ev_e2', changed('the new words')))).body.status).toBe('skipped');
    expect(texts()).toEqual(['the new words']);

    // An older edit that comes again after a newer one: only its own logged key stops it.
    await post(envelope('Ev_f1', changed('newer words', { edited: { user: 'U1', ts: '1700000150.000100' } })));
    expect((await post(envelope('Ev_e3', changed('the new words')))).body.status).toBe('skipped');
    expect(texts()).toEqual(['newer words']);
  });

  it('writes the new text when the same event comes again after a stop between the two writes', async () => {
    await post(envelope('Ev1', msg()));
    breakWritesAndFreeing(root, 'memories');
    expect((await post(envelope('Ev_e', changed('the new words')))).code).toBe(500);
    expect(texts()).toEqual([]);
    mendWritesAndFreeing(root, 'memories');
    await post(envelope('Ev_e', changed('the new words')));
    expect(texts()).toEqual(['the new words']);
  });

  it('changes nothing for a preview of the same text, or an edit of a message hippo never held or a person removed', async () => {
    await post(envelope('Ev1', msg()));
    await post(envelope('Ev_p', changed('the old words', { edited: undefined })));
    expect(texts()).toEqual(['the old words']);
    await post(envelope('Ev_x', changed('never seen', { ts: '1700000009.000100' })));
    expect(texts()).toEqual(['the old words']);
    await rawArchive(ctx, rows()[0]?.id ?? '', 'removed by a person');
    expect((await post(envelope('Ev_r', changed('the new words')))).body.status).toBe('skipped');
    expect(rows()).toHaveLength(0);
  });

  it('changes nothing for the same text on a row an earlier version stored with Slack escapes', async () => {
    const message = msg({ text: 'build &amp;&amp; test' });
    const old = messageToRememberOpts({ teamId: 'T1', channel: { id: 'C1', is_private: false }, message });
    if (!old) throw new Error('the message has a body');
    await rememberWithEventLog(
      ctx,
      { connector: 'slack', eventId: 'Ev_old' },
      { ...old, content: 'build &amp;&amp; test' },
    );
    const preview = changed('build &amp;&amp; test', { edited: undefined });

    expect((await post(envelope('Ev_p', preview))).body.status).toBe('skipped');
    expect(texts()).toEqual(['build &amp;&amp; test']);
  });

  it('takes new text with no edited, as a bot sends it, once however often the event comes', async () => {
    await post(envelope('Ev1', msg()));
    const update = envelope('Ev_b', changed('incident resolved', { edited: undefined }));
    expect((await post(update)).body.status).toBe('ingested');
    const id = rows()[0]?.id;
    expect((await post(update)).body.status).toBe('skipped');
    expect(rows().map((r) => [r.id, r.content])).toEqual([[id, 'incident resolved']]);
  });

  it('changes nothing for the same text with no edited, on an approved row and on a masked secret', async () => {
    const secret = `the key is AKIA${'Q'.repeat(16)}`;
    const outside = msg({ user_team: 'T2' });
    await importMessages([outside, msg({ ts: '1700000001.000100', text: secret })], { shared: true });
    for (const row of rows()) await quarantineApprove(ctx, row.id);
    const before = rows().map((r) => [r.id, r.content, r.scope]);
    expect(before.map(([, content]) => content)).not.toContain(secret);

    const shared = { is_ext_shared_channel: true };
    await post(envelope('Ev_p1', changed('the old words', { user_team: 'T2', edited: undefined }), shared));
    const preview = changed(secret, { ts: '1700000001.000100', edited: undefined });
    expect((await post(envelope('Ev_p2', preview, shared))).body.status).toBe('skipped');
    expect(rows().map((r) => [r.id, r.content, r.scope])).toEqual(before);
  });

  it.each([
    { kind: 'a public', isPrivate: false, shared: false, scope: 'slack:public:C1' },
    { kind: 'a private', isPrivate: true, shared: false, scope: 'slack:private:C1' },
    { kind: 'a held public', isPrivate: false, shared: true, scope: 'quarantine:private:slack:public:C1' },
  ])('keeps the scope of $kind message on an edit with no channel_type', async ({ isPrivate, shared, scope }) => {
    await importMessages([msg()], { isPrivate, shared });
    const event = { ...changed('the new words'), channel_type: undefined };
    await post(envelope('Ev_e', event, { is_ext_shared_channel: shared }));
    expect(rows().map((r) => [r.content, r.scope])).toEqual([['the new words', scope]]);
  });

  it('deletes, edits and does not import again a row filed under the other company', async () => {
    const outer = { team_id: 'T2', is_ext_shared_channel: true, authorizations: [{ team_id: 'T1' }] };
    const at = (n: number) => `170000004${n}.000100`;
    for (const n of [1, 2, 3]) {
      const opts = { teamId: 'T2', channel: { id: 'C1', is_private: false }, message: msg({ ts: at(n) }) };
      await rememberWithEventLog(ctx, { connector: 'slack', eventId: `Ev_old${n}` }, messageToRememberOpts(opts));
    }
    await post(envelope('Ev_d', msg({ subtype: 'message_deleted', deleted_ts: at(1) }), outer));
    await post(envelope('Ev_e', changed('the new words', { ts: at(2) }), outer));
    await importMessages([msg({ ts: at(3) })], { shared: true });
    expect(rows().map((r) => [r.content, r.artifactRef])).toEqual([
      ['the new words', `slack://T1/C1/${at(2)}`],
      ['the old words', `slack://T2/C1/${at(3)}`],
    ]);
  });

  it('takes the second of two edits made in one second', async () => {
    await post(envelope('Ev1', msg()));
    await post(envelope('Ev_a', changed('first change')));
    expect((await post(envelope('Ev_b', changed('second change')))).body.status).toBe('ingested');
    expect(texts()).toEqual(['second change']);
  });

  it('removes the row on an edit to a too-short text, and stores it again when it grows', async () => {
    await post(envelope('Ev1', msg()));
    const at = (editedTs: string) => ({ edited: { user: 'U1', ts: editedTs } });
    const emptied = await post(envelope('Ev_s', changed('ok', at('1700000101.000000'))));
    expect([emptied.code, emptied.body.status, texts()]).toEqual([200, 'skipped', []]);
    const grown = changed('long again', at('1700000102.000000'));
    await post(envelope('Ev_l', { ...grown, previous_message: msg({ text: 'ok' }) }));
    expect(texts()).toEqual(['long again']);
  });

  it('imports the rest of a page that holds a too-short message', async () => {
    const short = msg({ ts: '1700000001.000100', text: 'ok' });
    expect((await importMessages([short, msg()])).added).toBe(1);
    expect(texts()).toEqual(['the old words']);
  });

  it('stores no line Slack writes about the channel, live or imported, and keeps what a person or bot says', async () => {
    const text = '<@U1> has joined the channel';
    const join = msg({ subtype: 'channel_join', channel_type: 'group', text });
    expect((await post(envelope('Ev_j', join))).body.status).toBe('skipped');
    expect((await importMessages([{ ...join, ts: '1700000001.000100' }])).added).toBe(0);
    const topic = msg({ subtype: 'channel_topic', ts: '1700000002.000100', text: 'set the channel topic' });
    expect((await importMessages([topic])).added).toBe(0);
    const spoken = ['thread_broadcast', 'file_share', 'me_message', 'bot_message'];
    const said = spoken.map((subtype, i) => msg({ subtype, ts: `170000005${i}.000100`, text: `a ${subtype}` }));
    await importMessages(said);
    expect(new Set(texts())).toEqual(new Set(spoken.map((subtype) => `a ${subtype}`)));
  });

  it('removes the row of a tombstone', async () => {
    await post(envelope('Ev1', msg()));
    await post(envelope('Ev_t', changed('This message was deleted.', { subtype: 'tombstone', edited: undefined })));
    expect(rows()).toHaveLength(0);
  });

  it('leaves no mirror of the old text, and counts it forgotten, after a delete, an edit and a GitHub delete', async () => {
    await post(envelope('Ev1', msg()));
    await post(envelope('Ev2', msg({ ts: '1700000001.000100', text: 'edit me soon' })));
    const ref = 'github://acme/repo/issue/1/comment/2';
    await rememberWithEventLog(
      ctx,
      { connector: 'github', idempotencyKey: 'k1', deliveryId: 'd1', eventName: 'issue_comment' },
      { content: 'a github comment', kind: 'raw', scope: 'github:public:acme/repo', artifactRef: ref },
    );
    expect(mirrorsHolding('the old words')).toHaveLength(1);
    const before = forgotten();

    await post(envelope('Ev_d', deleted()));
    expect(mirrorsHolding('the old words')).toEqual([]);
    await post(envelope('Ev_e', changed('the new words', { ts: '1700000001.000100' })));
    expect(mirrorsHolding('edit me soon')).toEqual([]);
    await handleCommentDeleted(ctx, { artifactRef: ref, idempotencyKey: 'k2', deliveryId: 'd2', eventName: 'x' });
    expect(mirrorsHolding('a github comment')).toEqual([]);
    expect(forgotten()).toBe(before + 3);
  });

  it('holds a message of another or unknown team in a shared channel, on live, import and edit', async () => {
    const shared = { is_ext_shared_channel: true };
    const at = (n: number, over: Partial<SlackMessageEvent>) => msg({ ts: `170000000${n}.000100`, ...over });
    await post(envelope('Ev1', at(1, { user_team: 'T1', text: 'live own' }), shared));
    await post(envelope('Ev2', at(2, { user_team: 'T2', text: 'live other' }), shared));
    await post(envelope('Ev3', at(3, { text: 'live none' }), shared));
    await importMessages(
      [
        at(4, { team: 'T1', text: 'import own' }),
        at(5, { source_team: 'T2', text: 'import other' }),
        at(6, { text: 'import none' }),
      ],
      { shared: true },
    );
    await post(envelope('Ev_e', changed('edit other', { ts: '1700000001.000100', user_team: 'T2' }), shared));

    await post(envelope('Ev_o', changed('edit own', { ts: '1700000004.000100', user_team: 'T1' }), shared));

    const reasons = await held();
    expect(Object.fromEntries(rows().map((r) => [r.content, reasons.get(r.id) ?? 'free']))).toEqual({
      'edit other': 'outside-author:T2',
      'live other': 'outside-author:T2',
      'live none': 'outside-author:unknown',
      'edit own': 'free',
      'import other': 'outside-author:T2',
      'import none': 'outside-author:unknown',
    });
  });

  it('files a shared-channel message under our own team when team_id is the other company', async () => {
    await addWorkspace(ctx.store, { teamId: 'T1', tenantId: 'ours' });
    const extra = { team_id: 'T2', is_ext_shared_channel: true, authorizations: [{ team_id: 'T1' }] };
    await post(envelope('Ev1', msg({ user_team: 'T2' }), extra));
    expect(rows('ours').map((r) => [r.artifactRef, r.scope?.startsWith('quarantine:')])).toEqual([
      [`slack://T1/C1/${TS}`, true],
    ]);
  });

  it('leaves another team free in a channel that is not shared, and stores no join or leave line', async () => {
    await post(envelope('Ev1', msg({ user_team: 'T2' })));
    for (const [i, subtype] of ['channel_join', 'channel_leave', 'group_join', 'group_leave'].entries()) {
      await importMessages([msg({ subtype, ts: `170000002${i}.000100`, text: '<@U1> has joined' })]);
    }
    expect(rows().map((r) => r.scope)).toEqual(['slack:public:C1']);
  });

  it('replays a parked edit and delete with the same result as live', async () => {
    await post(envelope('Ev1', msg()));
    expect(await replay(envelope('Ev_e', changed('the new words')))).toMatchObject({ ok: true, status: 'ingested' });
    expect(texts()).toEqual(['the new words']);
    expect(await replay(envelope('Ev_d', deleted()))).toMatchObject({ ok: true, status: 'archived', memoryId: null });
    expect(rows()).toHaveLength(0);
  });

  it('leaves an approved imported message alone on a preview event with the old edited', async () => {
    const outside = msg({ user_team: 'T2', edited: { user: 'U1', ts: EDIT_TS } });
    await importMessages([outside], { shared: true });
    const id = rows()[0]?.id ?? '';
    await quarantineApprove(ctx, id);
    await post(envelope('Ev_p', changed('the old words', { user_team: 'T2' }), { is_ext_shared_channel: true }));
    expect(rows().map((r) => [r.id, r.scope])).toEqual([[id, 'slack:public:C1']]);
  });

  it('reads no row by address for a new message, and the addresses once for an import', async () => {
    const records = vi.spyOn(ctx.store.connectorEvents, 'eventRecord');
    const reads = vi.spyOn(ctx.store, 'entriesWhere');
    const twenty = Array.from({ length: 20 }, (_, i) => msg({ ts: `17000001${10 + i}.000100`, text: `note ${i}` }));
    for (const [i, m] of twenty.entries()) {
      await routeMessage(ctx, envelope(`Ev${i}`, m), m);
    }
    expect(reads).not.toHaveBeenCalled();
    await importMessages(twenty.map((m) => ({ ...m, ts: m.ts.replace('.000100', '.000200') })));
    expect(rows()).toHaveLength(40);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(records.mock.calls.filter((call) => call.length > 1 && call[1] !== undefined)).toEqual([]);
  });
});

describe('the copy of a message in the global store', () => {
  const inGlobal = () => loadAllEntries(home, 'default').map((row) => row.content);

  /** Stores the message and one that nobody touches, and shares both as a sleep does. */
  async function shareTwo(): Promise<void> {
    await post(envelope('Ev1', msg()));
    await post(envelope('Ev2', msg({ ts: '1700000001.000100', text: 'another message' })));
    for (const row of rows()) await shareToGlobal(ctx, parseMemoryId(row.id), { force: true });
    expect(inGlobal().sort()).toEqual(['another message', 'the old words']);
  }

  it.each([
    ['live delete', 'archived', async () => (await post(envelope('Ev_d', deleted()))).body],
    ['live edit', 'ingested', async () => (await post(envelope('Ev_e', changed('the new words')))).body],
    ['replayed delete', 'archived', () => replay(envelope('Ev_d', deleted()))],
    ['replayed edit', 'ingested', () => replay(envelope('Ev_e', changed('the new words')))],
  ])('goes on a %s, and the copy of another message stays', async (_event, status, send) => {
    await shareTwo();
    expect(await send()).toMatchObject({ status });
    expect(inGlobal()).toEqual(['another message']);
  });

  it('stays when a person promoted it', async () => {
    await post(envelope('Ev1', msg()));
    await promote(ctx, rows()[0]!.id);
    await post(envelope('Ev_d', deleted()));
    expect([texts(), inGlobal()]).toEqual([[], ['the old words']]);
  });

  it('stays while the message could not be removed, and goes when Slack sends the delete again', async () => {
    await shareTwo();
    vi.spyOn(ctx.store.connectorEvents, 'markEventSeen').mockRejectedValueOnce(new Error('disk full'));
    await expect(routeMessage(ctx, envelope('Ev_d', deleted()), deleted())).rejects.toThrow('disk full');
    expect([texts().sort(), inGlobal().sort()]).toEqual(Array(2).fill(['another message', 'the old words']));

    await routeMessage(ctx, envelope('Ev_d', deleted()), deleted());
    expect([texts(), inGlobal()]).toEqual(Array(2).fill(['another message']));
  });

  it('takes its facts and their copies on an edit, and leaves the ones a person pinned', async () => {
    await shareTwo();
    const message = rows().find((row) => row.content === 'the old words')!;
    const copy = loadAllEntries(home, 'default').find((row) => row.content === 'the old words')!;
    for (const pinned of [true, false]) {
      const read = { tags: ['extracted'], confidence: 'inferred' as const, pinned };
      writeEntry(home, createMemory(`a fact, pinned ${pinned}`, { ...read, extractedFrom: copy.id }));
      const fact = createMemory(`a project fact, pinned ${pinned}`, { ...read, extractedFrom: message.id });
      writeEntry(root, fact);
      await shareToGlobal(ctx, parseMemoryId(fact.id), { force: true });
    }
    expect(inGlobal()).toHaveLength(6);
    await post(envelope('Ev_e', changed('the new words')));
    expect(inGlobal().sort()).toEqual(['a fact, pinned true', 'a project fact, pinned true', 'another message']);
  });

  it('goes even when the summaries over the message cannot be read', async () => {
    await shareTwo();
    writeEntry(root, createMemory('a summary', { tags: ['dag-summary'], dagLevel: 2 }));
    vi.spyOn(ctx.store, 'entriesByIds').mockRejectedValue(new Error('disk full'));

    await expect(routeMessage(ctx, envelope('Ev_d', deleted()), deleted())).rejects.toThrow('disk full');
    expect(inGlobal()).toEqual(['another message']);
  });

  it('goes, and a new message is stored, while the settings file of the global store is broken', async () => {
    await shareTwo();
    writeFileSync(join(home, 'config.json'), '{ broken');
    expect((await post(envelope('Ev3', msg({ ts: '1700000002.000100', text: 'a new one' })))).code).toBe(200);
    expect((await post(envelope('Ev_d', deleted()))).body).toMatchObject({ status: 'archived' });
    expect([texts().sort(), inGlobal()]).toEqual([['a new one', 'another message'], ['another message']]);
  });

  it('is named on one line when it could not go, and the message is removed all the same', async () => {
    await shareTwo();
    const copy = loadAllEntries(home, 'default').find((row) => row.content === 'the old words')!;
    vi.spyOn(ctx.reach!.globalTarget!.store.entryWrites, 'remove').mockRejectedValue(new Error('disk full'));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    expect(await routeMessage(ctx, envelope('Ev_d', deleted()), deleted())).toMatchObject({ status: 'archived' });

    const lines = stderr.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(copy.id));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('disk full');
    expect(lines[0]).not.toContain('stack=');
    expect(texts()).toEqual(['another message']);
  });
});

describe('hippo slack backfill files under the workspace of the token', () => {
  const fakeSlack = (team: string | number) =>
    vi.fn(async (input: URL) => {
      if (input.pathname === '/api/auth.test') return Response.json({ ok: true, team_id: team });
      if (input.pathname === '/api/conversations.info') {
        return Response.json({ ok: true, channel: { is_private: false } });
      }
      return Response.json({ ok: true, messages: [msg()] });
    });

  async function backfill(team: string | number = 'T1') {
    // Over at once: the Slack rate pause is asserted in slack-import.test.ts and source-access.test.ts.
    // SAFETY: the pause passes no value, so nothing reads this one.
    vi.spyOn(timers, 'setTimeout').mockImplementation(async <T>(_ms?: number, value?: T) => value as T);
    const local = globalThis.fetch;
    const slack = fakeSlack(team);
    vi.stubGlobal('fetch', (input: URL, init?: RequestInit) =>
      input.host === 'slack.com' ? slack(input) : local(input, init),
    );
    vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-fake');
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts) => void errors.push(parts.join(' ')));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const code = await runSlack(cliConnectorSource(root, 'default'), ['backfill'], { channel: 'C1' }).then(
      () => 0,
      (e) => (e instanceof CliExit ? e.code : Promise.reject(e)),
    );
    return { code, errors: errors.join('\n') };
  }

  it('files under the tenant the workspace is mapped to', async () => {
    await addWorkspace(ctx.store, { teamId: 'T1', tenantId: 'ours' });
    expect((await backfill()).code).toBe(0);
    expect(rows('ours').map((r) => r.artifactRef)).toEqual([`slack://T1/C1/${TS}`]);
    expect(rows()).toHaveLength(0);
  });

  it('exits 2 and writes nothing for an unmapped workspace beside a mapped one', async () => {
    await addWorkspace(ctx.store, { teamId: 'T9', tenantId: 'theirs' });
    const r = await backfill();
    expect(r.code).toBe(2);
    expect(r.errors).toContain('Workspace T1 has no tenant here, so nothing was imported.');
    expect(r.errors).toContain('Add it: hippo slack workspaces add --team T1 --tenant <tenant>');
    expect([...rows(), ...rows('theirs')]).toEqual([]);
  });

  it('exits 2 when SLACK_TEAM_ID names another workspace, and 3 when auth.test names none', async () => {
    vi.stubEnv('SLACK_TEAM_ID', 'T7');
    const r = await backfill();
    expect(r.code).toBe(2);
    expect(r.errors).toContain(
      'SLACK_TEAM_ID is T7, but the token belongs to workspace T1. Correct one of them. Nothing was imported.',
    );
    expect((await backfill(5)).code).toBe(3);
    expect(rows()).toEqual([]);
  });
});
