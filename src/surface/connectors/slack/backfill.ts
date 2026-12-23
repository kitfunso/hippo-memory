import type { ConnectorContext } from '../ingest.js';
import { ingestMessage, messageKey } from './ingest.js';
import { UNKNOWN_TEAM } from './ref.js';
import type { EntryCursor } from '../../../base/ports/store/types.js';
import { READ_PAGE_ROWS, readPages } from '../../../base/util/pages.js';
import type { SlackMessageEvent } from './types.js';
import type { ChannelMeta } from './scope.js';
import { errorMessage, log } from '../../../base/util/log.js';

export interface SlackHistoryPage {
  messages: SlackMessageEvent[];
  next_cursor: string | null;
}

export type SlackHistoryFetcher = (args: {
  channelId: string;
  cursor: string | null;
  oldest?: string;
}) => Promise<SlackHistoryPage>;

export type SlackChannelLookup = (channelId: string) => Promise<ChannelMeta>;

export interface BackfillOptions {
  teamId: string;
  channelId: string;
  lookupChannel: SlackChannelLookup;
  fetcher: SlackHistoryFetcher;
  sinceTs?: string;
  maxMessages?: number;
}

const MIN_SLACK_TS_MS = 1_000_000_000_000;

export function slackTs(ms: number): string {
  return (Math.max(ms, MIN_SLACK_TS_MS) / 1000).toFixed(6);
}

function laterTs(a: string | null, b: string | undefined): string | null {
  if (a && b) return a > b ? a : b;
  return a ?? b ?? null;
}

async function lookupMeta(opts: BackfillOptions): Promise<ChannelMeta> {
  try {
    return await opts.lookupChannel(opts.channelId);
  } catch (err) {
    throw new Error(
      `cannot tell whether the channel is private, so nothing was imported: ${errorMessage(err)}`,
      { cause: err },
    );
  }
}

/** Whether a timestamp's message is stored: an earlier version logged it under `event_id`, which only
 * its address finds. The addresses are read once, since no index covers them. */
async function storedAlready(
  ctx: ConnectorContext,
  opts: BackfillOptions,
): Promise<(ts: string) => Promise<boolean>> {
  const under = { tenantId: ctx.tenantId, kinds: ['raw'], artifactRefPrefix: 'slack://' } as const;
  // Under any team: an earlier version could file a shared channel's message under the other company's.
  const tail = (ts: string): string => `/${opts.channelId}/${ts}`;
  const tails = new Set<string>();
  const pages = readPages((after?: EntryCursor) =>
    ctx.store.entriesWhere(under, { limit: READ_PAGE_ROWS, after }),
  );
  for await (const page of pages) {
    for (const row of page) tails.add(row.artifactRef?.replace(/^slack:\/\/[^/]*/, '') ?? '');
  }
  return async (ts) => {
    if (tails.has(tail(ts))) return true;
    const eventId = messageKey(UNKNOWN_TEAM, opts.channelId, ts);
    return (await ctx.store.connectorEvents.eventRecord({ connector: 'slack', eventId })).seen;
  };
}

export async function backfillChannel(
  ctx: ConnectorContext,
  opts: BackfillOptions,
): Promise<{ ingested: number; pages: number }> {
  const channel: ChannelMeta = { ...(await lookupMeta(opts)), id: opts.channelId };
  const cursors = ctx.store.connectorEvents;
  const at = { connector: 'slack', tenantId: ctx.tenantId, channelId: opts.channelId } as const;
  const resumeFrom: string | null = await cursors.cursor(at);
  const bound = laterTs(resumeFrom, opts.sinceTs);
  if (resumeFrom && opts.sinceTs && resumeFrom > opts.sinceTs) {
    log.warn(
      `slack backfill: the saved cursor ${resumeFrom} is later than --since; starting at the cursor.`,
    );
  }
  if (bound && bound !== resumeFrom) await cursors.saveCursor(at, bound);
  const isStored = await storedAlready(ctx, opts);
  let cursor: string | null = null;
  let ingested = 0;
  let pages = 0;
  let latestTs: string | null = bound;
  while (true) {
    const page = await opts.fetcher({
      channelId: opts.channelId,
      cursor,
      oldest: bound ?? undefined,
    });
    pages++;
    for (const msg of page.messages) {
      const input = { teamId: opts.teamId, channel, message: msg };
      const r = (await isStored(msg.ts)) ? null : await ingestMessage(ctx, input);
      if (r?.status === 'ingested') ingested++;
      if (!latestTs || msg.ts > latestTs) latestTs = msg.ts;
      if (opts.maxMessages && ingested >= opts.maxMessages) return { ingested, pages };
    }
    if (!page.next_cursor) break;
    cursor = page.next_cursor;
  }
  if (latestTs) await cursors.saveCursor(at, latestTs);
  return { ingested, pages };
}
