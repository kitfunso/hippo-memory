import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  backfillChannel,
  slackTs,
  type SlackHistoryFetcher,
  type SlackHistoryPage,
} from '../../src/surface/connectors/slack/backfill.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';

const ctx = (root: string): FullContext => apiCtx(root, 'default', { subject: 'connector:slack', role: 'admin' });

describe('backfillChannel cursor / oldest semantics', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('slack-bfc');
  });

  it('does NOT feed latest_ts as Slack cursor (would be opaque-token mismatch)', async () => {
    const db = openHippoDb(root);
    try {
      db.prepare(`INSERT INTO slack_cursors (tenant_id, channel_id, latest_ts, updated_at) VALUES (?,?,?,?)`).run(
        'default',
        'C1',
        '1700000000.000100',
        new Date().toISOString(),
      );
    } finally {
      closeHippoDb(db);
    }

    const calls: Array<{ cursor: string | null; oldest: string | undefined }> = [];
    const fetcher: SlackHistoryFetcher = async ({ cursor, oldest }) => {
      calls.push({ cursor, oldest });
      return { messages: [], next_cursor: null };
    };

    await backfillChannel(ctx(root), {
      teamId: 'T1',
      channelId: 'C1',
      lookupChannel: async (id) => ({ id, is_private: false }),
      fetcher,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].cursor).toBeNull();
    expect(calls[0].oldest).toBe('1700000000.000100');
  });

  it('subsequent pages within one run pass the next_cursor unchanged, oldest undefined', async () => {
    const calls: Array<{ cursor: string | null; oldest: string | undefined }> = [];
    const fetcher: SlackHistoryFetcher = async ({ cursor, oldest }) => {
      calls.push({ cursor, oldest });
      if (!cursor) {
        return {
          messages: [{ type: 'message', channel: 'C1', user: 'U1', text: 'pageone msg', ts: '1.1' }],
          next_cursor: 'OPAQUE_PAGE2_TOKEN',
        };
      }
      if (cursor === 'OPAQUE_PAGE2_TOKEN') {
        return {
          messages: [{ type: 'message', channel: 'C1', user: 'U1', text: 'pagetwo msg', ts: '2.2' }],
          next_cursor: null,
        };
      }
      throw new Error('unexpected cursor');
    };

    await backfillChannel(ctx(root), {
      teamId: 'T1',
      channelId: 'C1',
      lookupChannel: async (id) => ({ id, is_private: false }),
      fetcher,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].cursor).toBeNull();
    expect(calls[0].oldest).toBeUndefined();
    expect(calls[1].cursor).toBe('OPAQUE_PAGE2_TOKEN');
    expect(calls[1].oldest).toBeUndefined();
  });
  it('a rerun resumes at the stored cursor instead of re-paging history', async () => {
    const mkPage = (tss: string[], next: string | null): SlackHistoryPage => ({
      messages: tss.map((ts) => ({ ts, text: `m${ts}`, user: 'U1', type: 'message', channel: 'C1' })),
      next_cursor: next,
    });

    let firstRun = 0;
    const seed: SlackHistoryFetcher = async () => {
      firstRun++;
      return firstRun === 1 ? mkPage(['300.0', '200.0'], 'PAGE2') : mkPage(['100.0'], null);
    };
    const r1 = await backfillChannel(ctx(root), {
      teamId: 'T1',
      channelId: 'C1',
      lookupChannel: async (id) => ({ id, is_private: false }),
      fetcher: seed,
    });
    expect(r1.pages).toBe(2);

    const calls: Array<{ cursor: string | null; oldest?: string }> = [];
    const rerun: SlackHistoryFetcher = async ({ cursor, oldest }) => {
      calls.push({ cursor, oldest });
      return mkPage([], null);
    };
    await backfillChannel(ctx(root), {
      teamId: 'T1',
      channelId: 'C1',
      lookupChannel: async (id) => ({ id, is_private: false }),
      fetcher: rerun,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].oldest).toBe('300.0');
    expect(calls[0].cursor).toBeNull();
  });
});

describe('backfillChannel --since bound', () => {
  const SINCE = '1700000500.000000';
  const msg = (ts: string) => ({ type: 'message' as const, channel: 'C1', user: 'U1', text: `m${ts}`, ts });
  const at = (tenantId: string) => ({ connector: 'slack', tenantId, channelId: 'C1' }) as const;
  const lookupChannel = async (id: string) => ({ id, is_private: false });
  const slackRows = (root: string) => loadAllEntries(root, 'default').filter((e) => e.tags.includes('source:slack'));

  let root: string;
  beforeEach(() => {
    root = makeRoot('slack-bfs');
  });

  const seedCursor = (dir: string, latestTs: string): void => {
    const db = openHippoDb(dir);
    try {
      db.prepare(`INSERT INTO slack_cursors (tenant_id, channel_id, latest_ts, updated_at) VALUES (?,?,?,?)`).run(
        'default',
        'C1',
        latestTs,
        new Date().toISOString(),
      );
    } finally {
      closeHippoDb(db);
    }
  };

  const firstOldest = async (dir: string, sinceTs: string): Promise<string | undefined> => {
    const calls: Array<string | undefined> = [];
    await backfillChannel(ctx(dir), {
      teamId: 'T1',
      channelId: 'C1',
      lookupChannel,
      sinceTs,
      fetcher: async ({ oldest }) => {
        calls.push(oldest);
        return { messages: [], next_cursor: null };
      },
    });
    return calls[0];
  };

  it('starts at the later of the saved cursor and --since', async () => {
    seedCursor(root, '1700000000.000100');
    expect(await firstOldest(root, SINCE)).toBe(SINCE);

    const other = makeRoot('slack-bfs-other');
    seedCursor(other, SINCE);
    expect(await firstOldest(other, '1700000000.000100')).toBe(SINCE);
  });

  it('says on stderr that it starts at the saved cursor when the cursor is later than --since', async () => {
    seedCursor(root, SINCE);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await firstOldest(root, '1700000000.000100');
      const written = stderr.mock.calls.map((c) => String(c[0])).join('');
      expect(written).toContain(
        `slack backfill: the saved cursor ${SINCE} is later than --since; starting at the cursor.`,
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it('saves --since as the cursor when the first window is empty, for that tenant only', async () => {
    await backfillChannel(ctx(root), {
      teamId: 'T1',
      channelId: 'C1',
      lookupChannel,
      sinceTs: SINCE,
      fetcher: async () => ({ messages: [], next_cursor: null }),
    });

    expect(await ctx(root).store.connectorEvents.cursor(at('default'))).toBe(SINCE);
    expect(await ctx(root).store.connectorEvents.cursor(at('other'))).toBeNull();
  });

  it('turns a millisecond time into a ten-digit Slack ts, clamped at 1000000000', () => {
    expect(slackTs(Date.UTC(2026, 0, 1))).toBe('1767225600.000000');
    expect(slackTs(Date.UTC(2026, 0, 1) + 123)).toBe('1767225600.123000');
    expect(slackTs(0)).toBe('1000000000.000000');
  });

  it('sends the bound on every page, with the page cursor from page 2 on', async () => {
    const calls: Array<{ cursor: string | null; oldest: string | undefined }> = [];
    await backfillChannel(ctx(root), {
      teamId: 'T1',
      channelId: 'C1',
      lookupChannel,
      sinceTs: SINCE,
      fetcher: async ({ cursor, oldest }) => {
        calls.push({ cursor, oldest });
        return cursor
          ? { messages: [msg('1700000800.000000')], next_cursor: null }
          : { messages: [msg('1700000900.000000')], next_cursor: 'P2' };
      },
    });

    expect(calls).toEqual([
      { cursor: null, oldest: SINCE },
      { cursor: 'P2', oldest: SINCE },
    ]);
  });

  it('saves the cursor only when the walk reaches the end, so a rerun after an early stop reads the older pages', async () => {
    const stopped = backfillChannel(ctx(root), {
      teamId: 'T1',
      channelId: 'C1',
      lookupChannel,
      fetcher: async ({ cursor }) => {
        if (cursor) throw new Error('page 2 failed');
        return { messages: [msg('1700000900.000000'), msg('1700000800.000000')], next_cursor: 'P2' };
      },
    });

    await expect(stopped).rejects.toThrow(/page 2 failed/);
    expect(await ctx(root).store.connectorEvents.cursor(at('default'))).toBeNull();
    expect(slackRows(root)).toHaveLength(2);

    const calls: Array<{ cursor: string | null; oldest: string | undefined }> = [];
    await backfillChannel(ctx(root), {
      teamId: 'T1',
      channelId: 'C1',
      lookupChannel,
      fetcher: async ({ cursor, oldest }) => {
        calls.push({ cursor, oldest });
        return cursor
          ? { messages: [msg('1700000700.000000')], next_cursor: null }
          : { messages: [msg('1700000900.000000'), msg('1700000800.000000')], next_cursor: 'P2' };
      },
    });

    expect(calls[0].oldest).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(slackRows(root)).toHaveLength(3);
    expect(await ctx(root).store.connectorEvents.cursor(at('default'))).toBe('1700000900.000000');
  });

  it('saves no cursor when maxMessages stops the walk before the end', async () => {
    const calls: Array<string | null> = [];
    const r = await backfillChannel(ctx(root), {
      teamId: 'T1',
      channelId: 'C1',
      lookupChannel,
      maxMessages: 1,
      fetcher: async ({ cursor }) => {
        calls.push(cursor);
        return { messages: [msg('1700000900.000000'), msg('1700000800.000000')], next_cursor: 'P2' };
      },
    });

    expect(r.ingested).toBe(1);
    expect(calls).toEqual([null]);
    expect(await ctx(root).store.connectorEvents.cursor(at('default'))).toBeNull();
  });

  it('keeps the --since bound as the cursor when the walk stops early before it reaches the end', async () => {
    const stopped = backfillChannel(ctx(root), {
      teamId: 'T1',
      channelId: 'C1',
      lookupChannel,
      sinceTs: SINCE,
      fetcher: async ({ cursor }) => {
        if (cursor) throw new Error('page 2 failed');
        return { messages: [msg('1700000900.000000')], next_cursor: 'P2' };
      },
    });

    await expect(stopped).rejects.toThrow(/page 2 failed/);
    expect(await ctx(root).store.connectorEvents.cursor(at('default'))).toBe(SINCE);
  });
});
