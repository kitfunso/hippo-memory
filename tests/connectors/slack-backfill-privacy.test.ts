import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { backfillChannel, type SlackHistoryFetcher } from '../../src/surface/connectors/slack/backfill.js';
import { handleSlack } from '../../src/surface/cli/slack.js';
import type { JsonValue } from '../../src/base/util/json.js';
import type { CliFlags } from '../../src/surface/cli/flag-values.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';

const ctx = (root: string): FullContext => apiCtx(root, 'default', { subject: 'connector:slack', role: 'admin' });

const slackRows = (root: string) => loadAllEntries(root, 'default').filter((e) => e.tags.includes('source:slack'));

const savedCursor = (root: string, channelId: string) =>
  ctx(root).store.connectorEvents.cursor({ connector: 'slack', tenantId: 'default', channelId });

const oneMessage = (ts: string) => ({ type: 'message' as const, user: 'U1', text: `m${ts}`, ts });

describe('backfillChannel asks Slack whether the channel is private', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('slack-bfp');
  });

  it('imports nothing and saves no cursor when the lookup rejects', async () => {
    const fetcher = vi.fn<SlackHistoryFetcher>(async () => ({ messages: [], next_cursor: null }));

    const run = backfillChannel(ctx(root), {
      teamId: 'T1',
      channelId: 'C1',
      lookupChannel: async () => {
        throw new Error('slack: missing_scope');
      },
      fetcher,
    });

    await expect(run).rejects.toThrow(/cannot tell whether the channel is private/);
    await expect(run).rejects.toThrow(/missing_scope/);
    expect(fetcher).not.toHaveBeenCalled();
    expect(slackRows(root)).toHaveLength(0);
    expect(await savedCursor(root, 'C1')).toBeNull();
  });

  it('files a private channel and a DM under slack:private', async () => {
    const fetcher: SlackHistoryFetcher = async ({ channelId }) => ({
      messages: [{ ...oneMessage(channelId === 'C1' ? '1700000001.000100' : '1700000002.000100'), channel: channelId }],
      next_cursor: null,
    });

    await backfillChannel(ctx(root), {
      teamId: 'T1',
      channelId: 'C1',
      lookupChannel: async (id) => ({ id, is_private: true }),
      fetcher,
    });
    await backfillChannel(ctx(root), {
      teamId: 'T1',
      channelId: 'D1',
      lookupChannel: async (id) => ({ id, is_private: false, is_im: true }),
      fetcher,
    });

    expect(
      slackRows(root)
        .map((e) => e.scope)
        .sort(),
    ).toEqual(['slack:private:C1', 'slack:private:D1']);
  });
});

describe('hippo slack backfill through the CLI', () => {
  let root: string;
  let urls: string[];
  let printed: string[];
  let failed: string[];

  const stubSlack = (routes: Record<string, () => Response>): void => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        urls.push(url.toString());
        const route = routes[url.pathname];
        return route ? route() : new Response('{}', { status: 404 });
      }),
    );
  };

  const jsonReply = (body: JsonValue) => () => new Response(JSON.stringify(body), { status: 200 });

  const backfill = (flags: CliFlags) =>
    handleSlack({ hippoRoot: root, tenantId: 'default', args: ['backfill'], flags });

  beforeEach(() => {
    root = makeStore('slack-bfp-cli').root;
    urls = [];
    printed = [];
    failed = [];
    vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-fake');
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void printed.push(a.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void failed.push(a.join(' ')));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('files a private channel under slack:private and asks conversations.info before the history', async () => {
    stubSlack({
      '/api/conversations.info': jsonReply({ ok: true, channel: { id: 'C1', is_private: true } }),
      '/api/conversations.history': jsonReply({ ok: true, messages: [oneMessage('1700000001.000100')] }),
    });

    await backfill({ channel: 'C1' });

    const rows = slackRows(root);
    expect(rows).toHaveLength(1);
    expect(rows[0].scope).toBe('slack:private:C1');
    expect(urls.map((u) => new URL(u).pathname)).toEqual(['/api/conversations.info', '/api/conversations.history']);
  });

  it('exits 3 and imports nothing when Slack will not say whether the channel is private', async () => {
    stubSlack({
      '/api/conversations.info': jsonReply({ ok: false, error: 'missing_scope', needed: 'channels:read' }),
      '/api/conversations.history': jsonReply({ ok: true, messages: [oneMessage('1700000001.000100')] }),
    });

    await expect(backfill({ channel: 'C1' })).rejects.toMatchObject({ code: 3 });

    const stderr = failed.join('\n');
    expect(stderr).toMatch(/missing_scope/);
    expect(stderr).toMatch(/channels:read/);
    expect(stderr).toMatch(/nothing was imported/);
    expect(urls.some((u) => new URL(u).pathname === '/api/conversations.history')).toBe(false);
    expect(slackRows(root)).toHaveLength(0);
  });

  it('sends --since as the oldest bound', async () => {
    stubSlack({
      '/api/conversations.info': jsonReply({ ok: true, channel: { id: 'C1', is_private: false } }),
      '/api/conversations.history': jsonReply({ ok: true, messages: [] }),
    });

    await backfill({ channel: 'C1', since: '2026-01-01T00:00:00Z' });

    const history = urls.find((u) => new URL(u).pathname === '/api/conversations.history');
    expect(new URL(history ?? '').searchParams.get('oldest')).toBe('1767225600.000000');
  });

  it.each([['yesterday'], ['2999-01-01'], ['2026-02-30'], ['2026-02-30T10:00:00Z'], [true]])(
    'exits 1 on --since %j, before any Slack call',
    async (since) => {
      stubSlack({});

      await expect(backfill({ channel: 'C1', since })).rejects.toMatchObject({ code: 1 });

      expect(failed.join('\n')).toMatch(/--since/);
      expect(urls).toEqual([]);
    },
  );
});
