import { describe, it, expect, vi } from 'vitest';
import { slackChannelLookup, slackHistoryFetcher } from '../../src/surface/connectors/slack/web-client.js';
import { scopeFromChannel } from '../../src/surface/connectors/slack/scope.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { paddedJsonResponse } from '../_helpers/padded-response.js';

type FetchImpl = typeof fetch;

describe('slackHistoryFetcher', () => {
  it('GETs conversations.history with bearer token + cursor', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch: FetchImpl = vi.fn(async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          ok: true,
          messages: [{ type: 'message', channel: 'C1', text: 'hi', ts: '1.1' }],
          response_metadata: { next_cursor: 'NEXT' },
        }),
        { status: 200 },
      );
    });
    const fetcher = slackHistoryFetcher('xoxb-fake', fakeFetch);
    const page = await fetcher({ channelId: 'C1', cursor: null });
    expect(page.messages).toHaveLength(1);
    expect(page.next_cursor).toBe('NEXT');
    expect(calls[0].url).toContain('channel=C1');
    // SAFETY: slackHistoryFetcher (src/surface/connectors/slack/web-client.ts) always
    // builds init.headers as a plain object literal, never a Headers instance
    // or an array-of-pairs, so narrowing the HeadersInit union here is sound.
    const headers = calls[0].init?.headers as Record<string, string> | undefined;
    expect(headers?.authorization).toBe('Bearer xoxb-fake');
  });

  it('throws when ok=false', async () => {
    const fakeFetch: FetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ ok: false, error: 'not_in_channel' }), { status: 200 }),
    );
    const fetcher = slackHistoryFetcher('t', fakeFetch);
    await expect(fetcher({ channelId: 'C1', cursor: null })).rejects.toThrow(/not_in_channel/);
  });
});

describe('slackHistoryFetcher: a reply that is not the documented shape', () => {
  const SECRET = 'xoxb-secret-token';
  const SLACK_CAP_BYTES = 64 * 1024 * 1024;

  /** The rejection of one page fetch whose reply is `reply`; a page that came back fails the test. */
  async function failure(reply: Response): Promise<Error> {
    const fetcher = slackHistoryFetcher(SECRET, async () => reply);
    const outcome = await fetcher({ channelId: 'C0CHANNEL', cursor: 'CURSOR1' }).then(
      (page) => page,
      (err: Error) => err,
    );
    if (!(outcome instanceof Error)) {
      throw new Error(`expected a rejection, got a page of ${outcome.messages.length} messages`);
    }
    return outcome;
  }

  function expectNamesTheReply(err: Error, reason: RegExp): void {
    expect(err.message).toMatch(/^slack: HTTP 200 on \/api\/conversations\.history: /);
    expect(err.message).toMatch(reason);
    // The query string holds the channel and the cursor; the header holds the token.
    expect(err.message).not.toMatch(/C0CHANNEL|CURSOR1|xoxb/);
  }

  it('throws on an HTML error page served with status 200', async () => {
    const err = await failure(new Response('<html><body>Service Unavailable</body></html>', { status: 200 }));
    expectNamesTheReply(err, /reply is not JSON/);
    expect(err.cause).toBeInstanceOf(Error);
  });

  it('throws on a null body, an array body and a reply with no body at all', async () => {
    expectNamesTheReply(await failure(new Response('null', { status: 200 })), /not a JSON object/);
    expectNamesTheReply(await failure(new Response('[]', { status: 200 })), /not a JSON object/);
    expectNamesTheReply(await failure(new Response(null, { status: 200 })), /reply has no body/);
  });

  it('throws when `messages` is not an array', async () => {
    const body = JSON.stringify({ ok: true, messages: { 0: { type: 'message', ts: '1.1' } } });
    expectNamesTheReply(await failure(new Response(body, { status: 200 })), /`messages` is not an array/);
  });

  it('throws on a body over the byte cap', async () => {
    const err = await failure(paddedJsonResponse('{"ok":true,"messages":[]', '}', SLACK_CAP_BYTES));
    expectNamesTheReply(err, new RegExp(`reply over ${SLACK_CAP_BYTES} bytes`));
  });

  it('still reads a well-formed page: other entries dropped, the channel stamped, a missing cursor null', async () => {
    const body = {
      ok: true,
      messages: [
        { type: 'message', text: 'hi', ts: '1.1' },
        null,
        'x',
        { type: 'reaction', ts: '1.2' },
        { type: 'message' },
      ],
    };
    const fetcher = slackHistoryFetcher(SECRET, async () => new Response(JSON.stringify(body), { status: 200 }));
    const page = await fetcher({ channelId: 'C0CHANNEL', cursor: null });
    expect(page.messages).toEqual([{ type: 'message', text: 'hi', ts: '1.1', channel: 'C0CHANNEL' }]);
    expect(page.next_cursor).toBeNull();
  });
});

describe('slackChannelLookup', () => {
  const infoReply = (channel?: JsonValue) => new Response(JSON.stringify({ ok: true, channel }), { status: 200 });

  it('GETs conversations.info with the channel and the bearer token, and maps is_private', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const replies = [infoReply({ id: 'C1', is_private: true }), infoReply({ id: 'C1', is_private: false })];
    const fakeFetch: FetchImpl = vi.fn(async (input, init) => {
      calls.push({ url: String(input), init });
      return replies.shift() ?? infoReply();
    });
    const lookup = slackChannelLookup('xoxb-fake', fakeFetch);

    const priv = await lookup('C1');
    const pub = await lookup('C1');

    const url = new URL(calls[0].url);
    expect(url.pathname).toBe('/api/conversations.info');
    expect(url.searchParams.get('channel')).toBe('C1');
    // SAFETY: slackApiGet builds init.headers as a plain object literal, so narrowing the HeadersInit union is sound.
    const headers = calls[0].init?.headers as Record<string, string> | undefined;
    expect(headers?.authorization).toBe('Bearer xoxb-fake');
    expect(scopeFromChannel(priv)).toBe('slack:private:C1');
    expect(scopeFromChannel(pub)).toBe('slack:public:C1');
  });

  it('reads a DM and a group DM as private even when Slack says is_private is false', async () => {
    const replies = [
      infoReply({ id: 'D1', is_im: true, is_private: false }),
      infoReply({ id: 'G1', is_mpim: true, is_private: false }),
    ];
    const lookup = slackChannelLookup('xoxb-fake', async () => replies.shift() ?? infoReply());

    expect(scopeFromChannel(await lookup('D1'))).toBe('slack:private:D1');
    expect(scopeFromChannel(await lookup('G1'))).toBe('slack:private:G1');
  });

  it('reads a channel with no is_private field as private', async () => {
    const lookup = slackChannelLookup('xoxb-fake', async () => infoReply({ id: 'C1' }));

    expect(scopeFromChannel(await lookup('C1'))).toBe('slack:private:C1');
  });

  it('rejects with the Slack error code and the scope Slack needs, and never the token', async () => {
    const missing = slackChannelLookup(
      'xoxb-fake',
      async () =>
        new Response(JSON.stringify({ ok: false, error: 'missing_scope', needed: 'channels:read' }), { status: 200 }),
    );
    const unknown = slackChannelLookup(
      'xoxb-fake',
      async () => new Response(JSON.stringify({ ok: false, error: 'channel_not_found' }), { status: 200 }),
    );

    const first = await missing('C1').then(
      () => new Error('resolved'),
      (err: Error) => err,
    );
    const second = await unknown('C1').then(
      () => new Error('resolved'),
      (err: Error) => err,
    );

    expect(first.message).toMatch(/missing_scope/);
    expect(first.message).toMatch(/channels:read/);
    expect(first.message).not.toMatch(/xoxb/);
    expect(second.message).toMatch(/channel_not_found/);
    expect(second.message).not.toMatch(/xoxb/);
  });

  it('rejects after three rate-limited replies, and on a reply with no channel object', async () => {
    const limited = vi.fn(async () => new Response('{}', { status: 429, headers: { 'retry-after': '0' } }));

    await expect(slackChannelLookup('xoxb-fake', limited)('C1')).rejects.toThrow(/rate-limited/);
    expect(limited).toHaveBeenCalledTimes(3);
    await expect(slackChannelLookup('xoxb-fake', async () => infoReply())('C1')).rejects.toThrow(/no channel object/);
  });
});
