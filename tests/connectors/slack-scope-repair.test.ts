// What Slack answers for a channel opens or closes its old rows, and sleep joins the closed ones again.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import timers from 'node:timers/promises';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import type { JsonObject } from '../../src/base/util/json.js';
import { consolidate } from '../../src/index.js';
import { cliConnectorSource } from '../../src/surface/cli/connector-source.js';
import { formatDoctor, runDoctor } from '../../src/surface/cli/doctor.js';
import { CliExit } from '../../src/surface/cli/exit.js';
import { runSlack } from '../../src/surface/cli/slack.js';
import { diagnosticsBodies } from '../_helpers/cli-stores.js';
import { makeScriptedFetcher } from '../_helpers/dag-rebuild.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeStore } from '../_helpers/make-root.js';
import {
  factOf,
  heldScopeOf,
  joinedNote,
  metaOf,
  oldMessage,
  put,
  rewind,
  rowsById,
  scopesOf,
  summaryOf,
  update,
  withDb,
} from '../_helpers/old-slack-store.js';
import { loadAllEntries } from '../_helpers/root-forms.js';

const LEGACY = 'unknown:legacy';

let base: string;
let root: string;
let out: string[];

beforeEach(() => {
  ({ base, root } = makeStore('slack-repair', { config: { replay: { count: 0 }, embeddings: { enabled: false } } }));
  out = [];
  vi.stubEnv('HIPPO_HOME', join(base, 'home'));
  vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-fake');
  // Over at once: the Slack rate pause is asserted in slack-import.test.ts and source-access.test.ts.
  // SAFETY: the pause passes no value, so nothing reads this one.
  vi.spyOn(timers, 'setTimeout').mockImplementation(async <T>(_ms?: number, value?: T) => value as T);
  vi.spyOn(console, 'log').mockImplementation((...parts) => void out.push(parts.join(' ')));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

const listed = (): string[] =>
  // SAFETY: only the store writes this key, each time from a list of its closed channels.
  (JSON.parse(metaOf(root, 'slack_closed_channels') || '[]') as { channel: string }[]).map((c) => c.channel);

function upgrade(): void {
  rewind(root);
  update(root);
}

const NO_MESSAGES: JsonObject = { ok: true, messages: [], response_metadata: { next_cursor: '' } };

/** `hippo slack backfill` with a Slack that names the channel's type, or refuses to. */
async function backfill(channel: string, info: JsonObject, history: JsonObject = NO_MESSAGES): Promise<number> {
  const answers = new Map<string, JsonObject>([
    ['auth.test', { ok: true, team_id: 'T1' }],
    ['conversations.info', info],
    ['conversations.history', history],
  ]);
  vi.stubGlobal('fetch', async (url: URL) => Response.json(answers.get(url.pathname.slice('/api/'.length))));
  out.length = 0;
  return runSlack(cliConnectorSource(root, 'default'), ['backfill'], { channel }).then(
    () => 0,
    (e) => (e instanceof CliExit ? e.code : Promise.reject(e)),
  );
}

const typed = (over: JsonObject): JsonObject => ({ ok: true, channel: { is_private: false, ...over } });

describe('the next import', () => {
  it('opens a public channel in live, faded and held rows', async () => {
    const live = oldMessage(root, 'C1', 1);
    const faded = oldMessage(root, 'C1', 2, { place: 'faded' });
    const held = oldMessage(root, 'C1', 3, { place: 'held' });
    const note = put(root, joinedNote([live]));
    upgrade();
    expect(await backfill('C1', typed({}))).toBe(0);
    expect(scopesOf(root, [live, faded, held, note])).toEqual([
      'slack:public:C1',
      'slack:public:C1',
      'quarantine:private:slack:public:C1',
      LEGACY,
    ]);
    expect(heldScopeOf(root, held.id)).toBe('slack:public:C1');
    expect(out[0]).toBe('Slack says that this channel is public: 3 rows are open again.');
    await backfill('C1', typed({}));
    expect(out.join('\n')).not.toContain('Slack says');
  });

  it('closes the old messages when Slack now says private', async () => {
    const message = oldMessage(root, 'C1', 1, { eventId: 'Ev1' });
    const note = put(root, joinedNote([message]));
    upgrade();
    expect(scopesOf(root, [message, note])).toEqual(['slack:public:C1', null]);
    expect(await backfill('C1', typed({ is_private: true }))).toBe(0);
    expect(scopesOf(root, [message, note])).toEqual(['slack:private:C1', LEGACY]);
    expect(out[0]).toBe('Slack says that this channel is private: 2 rows are closed.');
  });

  it('changes no scope when Slack does not answer', async () => {
    const closed = oldMessage(root, 'C1', 1);
    const open = oldMessage(root, 'C2', 1, { eventId: 'Ev1' });
    upgrade();
    for (const channel of ['C1', 'C2']) {
      expect(await backfill(channel, { ok: false, error: 'channel_not_found' })).toBe(3);
    }
    expect(scopesOf(root, [closed, open])).toEqual(['slack:private:C1', 'slack:public:C2']);
    expect(listed()).toEqual(['C1']);
  });

  it('keeps the review of a held message valid after a move', async () => {
    const [stays, opens] = [oldMessage(root, 'C1', 1, { place: 'held' }), oldMessage(root, 'C2', 1, { place: 'held' })];
    upgrade();
    await backfill('C2', typed({}));
    const { quarantine } = sqliteStore(root);
    for (const { id } of [stays, opens]) await quarantine.decideQuarantined('default', id, 'approve', 'test');
    expect(scopesOf(root, [stays, opens])).toEqual(['slack:private:C1', 'slack:public:C2']);
  });

  it('has moved the scope, and not the cursor, when the history read fails', async () => {
    const message = oldMessage(root, 'C1', 1);
    upgrade();
    const at = { connector: 'slack', tenantId: 'default', channelId: 'C1' } as const;
    const { connectorEvents } = sqliteStore(root);
    await connectorEvents.saveCursor(at, '5.000000');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await backfill('C1', typed({}), { ok: false, error: 'missing_scope' })).not.toBe(0);
    expect(errors.mock.calls.join('\n')).toContain('missing_scope');
    expect(scopesOf(root, [message])).toEqual(['slack:public:C1']);
    expect(await connectorEvents.cursor(at)).toBe('5.000000');
  });

  it('keeps the summary mark of a row that opens, and drops it from one that closes', async () => {
    const [opens, closes] = [oldMessage(root, 'C1', 1), oldMessage(root, 'C2', 1, { eventId: 'Ev1' })];
    upgrade();
    const dirty = (): unknown[] =>
      withDb(root, (db) =>
        [opens, closes].map(({ id }) => db.prepare('SELECT summary_dirty AS d FROM memories WHERE id = ?').get(id)),
      );
    withDb(root, (db) => db.exec('UPDATE memories SET summary_dirty = 1'));
    await sqliteStore(root).connectorEvents.setChannelScope?.({ tenantId: 'default', channelId: 'C1' }, true);
    await sqliteStore(root).connectorEvents.setChannelScope?.({ tenantId: 'default', channelId: 'C2' }, false);
    expect(dirty()).toEqual([{ d: 1 }, { d: 0 }]);
  });

  it('changes nothing of a second tenant', async () => {
    const mine = oldMessage(root, 'C1', 1);
    const theirs = oldMessage(root, 'C1', 2, { tenantId: 'beta' });
    const note = put(root, joinedNote([theirs], { tenantId: 'beta', scope: null }));
    upgrade();
    withDb(root, (db) => db.exec("DELETE FROM meta WHERE key LIKE 'mirror_due:%'"));
    await sqliteStore(root).connectorEvents.setChannelScope?.({ tenantId: 'default', channelId: 'C1' }, true);
    expect(scopesOf(root, [mine, theirs, note])).toEqual(['slack:public:C1', 'slack:private:C1', LEGACY]);
    expect(JSON.parse(metaOf(root, 'slack_closed_channels'))).toEqual([{ tenantId: 'beta', channel: 'C1', rows: 2 }]);
    await sqliteStore(root).connectorEvents.setChannelScope?.({ tenantId: 'beta', channelId: 'C1' }, true);
    await sqliteStore(root).connectorEvents.setChannelScope?.({ tenantId: 'default', channelId: 'C1' }, false);
    expect(scopesOf(root, [mine, theirs])).toEqual(['slack:private:C1', 'slack:public:C1']);
    expect(listed()).toEqual([]);
  });
});

describe('sleep after the update', () => {
  const bySource = (source: string): MemoryEntry[] =>
    loadAllEntries(root, 'default').filter((e) => e.source === source);

  it('joins the messages of a closed note again, under their scope', async () => {
    const messages = [1, 2].map((n) => oldMessage(root, 'C1', n));
    const old = put(root, joinedNote(messages));
    upgrade();
    await consolidate(root);
    const fresh = bySource('consolidation').filter((e) => e.id !== old.id);
    expect(fresh.map((e) => [e.scope, [...e.parents].sort()])).toEqual([
      ['slack:private:C1', messages.map((m) => m.id).sort()],
    ]);
    expect(scopesOf(root, [old])).toEqual([LEGACY]);
  });

  it('reads the facts of a message again when its old fact is under the closed scope', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    const message = oldMessage(root, 'C1', 1);
    const old = put(root, factOf(message, { scope: null }));
    upgrade();
    const model = makeScriptedFetcher(() => JSON.stringify([{ content: 'Ana owns the payroll run', tags: [] }]));
    await consolidate(root, { fetcher: model });
    const fresh = loadAllEntries(root, 'default').filter((e) => e.extractedFrom === message.id && e.id !== old.id);
    expect(fresh.map((e) => e.scope)).toEqual(['slack:private:C1']);
  });

  it('takes no closed row as a source, sleep after sleep', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    for (const n of [1, 2]) oldMessage(root, 'C1', n, { over: { scope: LEGACY } });
    const prompts: string[] = [];
    const model = makeScriptedFetcher((_, prompt) => (prompts.push(prompt), '[]'));
    await consolidate(root, { fetcher: model });
    await consolidate(root, { fetcher: model });
    expect(loadAllEntries(root, 'default')).toHaveLength(2);
    expect(prompts).toEqual([]);
  });

  it('sends no closed note or summary to a model', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    const messages = [1, 2, 3].map((n) => oldMessage(root, 'C1', n));
    const summaries = [1, 2].map((n) => put(root, summaryOf({ content: `closed payroll summary ${n}` })));
    messages.forEach((from, n) => {
      put(root, factOf(from, { scope: null, content: `closed payroll fact ${n}` }));
      put(root, factOf(from, { scope: null, content: `linked payroll fact ${n}`, dagParentId: summaries[n % 2]!.id }));
    });
    upgrade();
    const prompts: string[] = [];
    await consolidate(root, { fetcher: makeScriptedFetcher((_, prompt) => (prompts.push(prompt), '[]')) });
    // The messages themselves are read again; nothing made from them is.
    expect(prompts.filter((p) => /closed payroll|linked payroll/.test(p))).toEqual([]);
    expect(rowsById(root).get(summaries[0]!.id)?.scope).toBe(LEGACY);
  });
});

describe('hippo doctor', () => {
  const report = () => runDoctor({ diagnosticsBodies, tenantId: 'default', cwd: base, home: base, version: 'test' });

  it('names each closed channel in doctor until Slack answers', async () => {
    for (const channel of ['C0PRV', 'D0DIR']) for (const n of [1, 2]) oldMessage(root, channel, n);
    upgrade();
    const check = (await report()).checks.find((c) => c.id === 'slack-scope');
    expect(check).toMatchObject({
      status: 'warn',
      detail:
        'hippo closed 2 Slack channels, because the store has no proof that they are public. ' +
        'Imports by version 3.38.0 and older kept none: C0PRV (2), D0DIR (2)',
    });
    const text = formatDoctor(await report());
    expect(text).toContain('fix: hippo slack backfill --channel <id> reads the type of a channel from Slack.');
    expect(text).toMatch(/\n {21,}To read one now: hippo recall "\.\.\." --scope slack:private:<id>\n/);
    expect(text).toMatch(/\n {21,}Its old joined notes: --scope unknown:legacy\n/);

    await backfill('C0PRV', typed({}));
    expect((await report()).checks.find((c) => c.id === 'slack-scope')?.detail).toContain('closed 1 Slack channel,');
    await backfill('D0DIR', typed({ is_im: true }));
    expect((await report()).checks.find((c) => c.id === 'slack-scope')).toBeUndefined();
  });

  it('names the tenant of a closed channel that is not the default one', async () => {
    oldMessage(root, 'C0ACME', 1, { tenantId: 'acme' });
    oldMessage(root, 'C0OWN', 1);
    upgrade();
    const check = (await report()).checks.find((c) => c.id === 'slack-scope');
    expect(check?.detail).toContain('kept none: C0ACME of tenant acme (1), C0OWN (1)');
  });
});
