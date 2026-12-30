import {
  countImport,
  newImportCounts,
  type ConnectorContext,
  type ImportCounts,
} from '../ingest.js';
import { messageToRememberOpts } from './transform.js';
import { isQuarantineScope } from '../../../base/memory/liveness.js';
import { SlackApiError } from './web-client.js';
import { ingestMessage, messageKey } from './ingest.js';
import { UNKNOWN_TEAM } from './ref.js';
import type { EntryCursor } from '../../../base/ports/store/types.js';
import { READ_PAGE_ROWS, readPages } from '../../../base/util/pages.js';
import type { SlackMessageEvent } from './types.js';
import { scopeFromChannel, type ChannelMeta } from './scope.js';
import { isPublicConnectorScope } from '../../../base/scope/recall-scope.js';
import { fetchErrorMessage, log } from '../../../base/util/log.js';
import { redactSecretsStrict } from '../../../base/util/secret-detect.js';

export interface SlackHistoryPage {
  messages: SlackMessageEvent[];
  next_cursor: string | null;
}

export type SlackHistoryFetcher = (args: {
  channelId: string;
  cursor: string | null;
  oldest?: string;
}) => Promise<SlackHistoryPage>;

export type SlackRepliesFetcher = (args: {
  channelId: string;
  ts: string;
  cursor: string | null;
}) => Promise<SlackHistoryPage>;

export type SlackChannelLookup = (channelId: string) => Promise<ChannelMeta>;

export interface BackfillOptions {
  teamId: string;
  channelId: string;
  lookupChannel: SlackChannelLookup;
  fetcher: SlackHistoryFetcher;
  replies: SlackRepliesFetcher;
  /** Filled as the import runs, so a caller still has the counts when it stops. */
  counts?: SlackImportCounts;
  /** After each history page and its threads. */
  onPage?: (counts: Readonly<SlackImportCounts>) => void;
  /** Once, when Slack's answer moved stored rows of the channel to another scope. */
  onScope?: (isPublic: boolean, rows: number) => void;
  sinceTs?: string;
}

/** `added`, `known`, `waiting` and `skipped` add up to the messages read. */
export interface SlackImportCounts extends ImportCounts {
  /** No text for a memory: a line Slack writes, or an empty message. */
  skipped: number;
  pages: number;
  threads: number;
}

export const newSlackImportCounts = (): SlackImportCounts => ({
  ...newImportCounts(),
  skipped: 0,
  pages: 0,
  threads: 0,
});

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
      `cannot tell whether the channel is private, so nothing was imported: ` +
        redactSecretsStrict(fetchErrorMessage(err)),
      { cause: err },
    );
  }
}

/** Whether a timestamp's message is stored: an earlier version logged it under `event_id`, which only
 * its address finds. The addresses are read once, since no index covers them. */
async function storedAlready(
  ctx: ConnectorContext,
  opts: BackfillOptions,
): Promise<{ isStored: (ts: string) => Promise<boolean>; held: ReadonlySet<string> }> {
  const under = { tenantId: ctx.tenantId, kinds: ['raw'], artifactRefPrefix: 'slack://' } as const;
  // Under any team: an earlier version could file a shared channel's message under the other company's.
  const tail = (ts: string): string => `/${opts.channelId}/${ts}`;
  const tails = new Set<string>();
  const held = new Set<string>();
  const pages = readPages((after?: EntryCursor) =>
    ctx.store.entriesWhere(under, { limit: READ_PAGE_ROWS, after }),
  );
  for await (const page of pages) {
    for (const row of page) {
      const at = row.artifactRef?.replace(/^slack:\/\/[^/]*/, '') ?? '';
      tails.add(at);
      if (isQuarantineScope(row.scope)) held.add(at.slice(at.lastIndexOf('/') + 1));
    }
  }
  const isStored = async (ts: string): Promise<boolean> => {
    if (tails.has(tail(ts))) return true;
    const eventId = messageKey(UNKNOWN_TEAM, opts.channelId, ts);
    return (await ctx.store.connectorEvents.eventRecord({ connector: 'slack', eventId })).seen;
  };
  return { isStored, held };
}

interface Run {
  readonly ctx: ConnectorContext;
  readonly opts: BackfillOptions;
  readonly channel: ChannelMeta;
  readonly counts: SlackImportCounts;
  readonly isStored: (ts: string) => Promise<boolean>;
  /** The timestamps of stored rows that wait for review. */
  readonly held: ReadonlySet<string>;
  /** A reply also sent to the channel is read twice and counted once. */
  readonly read: Set<string>;
}

async function takeMessage(run: Run, message: SlackMessageEvent): Promise<void> {
  const { ctx, opts, channel, counts } = run;
  if (run.read.has(message.ts)) return;
  run.read.add(message.ts);
  if (await run.isStored(message.ts)) {
    // A stored row that still waits is counted as waiting, so the run says where to see it.
    if (!run.held.has(message.ts)) counts.known++;
    else {
      const input = { teamId: opts.teamId, channel, message };
      const outside = messageToRememberOpts(input)?.hold !== undefined;
      counts.waiting[outside ? 'outside-author' : 'instruction']++;
    }
    return;
  }
  const result = await ingestMessage(ctx, { teamId: opts.teamId, channel, message });
  if (result.status === 'skipped') counts.skipped++;
  else countImport(counts, result);
}

/** Slack answers `thread_not_found` for a thread that has no replies. */
async function repliesPage(
  opts: BackfillOptions,
  ts: string,
  cursor: string | null,
): Promise<SlackHistoryPage> {
  try {
    return await opts.replies({ channelId: opts.channelId, ts, cursor });
  } catch (err) {
    if (err instanceof SlackApiError && err.code === 'thread_not_found') {
      return { messages: [], next_cursor: null };
    }
    throw err;
  }
}

/** Reads a thread once: its mark is logged after the last reply, so a stopped thread is read again. */
async function takeThread(run: Run, parentTs: string): Promise<void> {
  const { ctx, opts, counts } = run;
  const events = ctx.store.connectorEvents;
  const eventId = `thread:${opts.teamId}:${opts.channelId}:${parentTs}`;
  const mark = { connector: 'slack', eventId } as const;
  if ((await events.eventRecord(mark)).seen) return;
  let cursor: string | null = null;
  do {
    const page = await repliesPage(opts, parentTs, cursor);
    for (const reply of page.messages) await takeMessage(run, reply);
    cursor = page.next_cursor;
  } while (cursor);
  await events.markEventSeen(mark);
  counts.threads++;
}

/** Imports history from `bound` on and answers the newest timestamp it saw, replies aside. */
async function takeHistory(run: Run, bound: string | null): Promise<string | null> {
  const { opts, counts } = run;
  let cursor: string | null = null;
  let latestTs = bound;
  do {
    const page = await opts.fetcher({
      channelId: opts.channelId,
      cursor,
      oldest: bound ?? undefined,
    });
    counts.pages++;
    // The whole page first: a delete or edit that lands during a thread read then finds its row.
    for (const message of page.messages) {
      await takeMessage(run, message);
      if (!latestTs || message.ts > latestTs) latestTs = message.ts;
    }
    for (const message of page.messages) {
      if ((message.reply_count ?? 0) > 0) await takeThread(run, message.ts);
    }
    opts.onPage?.(counts);
    cursor = page.next_cursor;
  } while (cursor);
  return latestTs;
}

export async function backfillChannel(
  ctx: ConnectorContext,
  opts: BackfillOptions,
): Promise<SlackImportCounts> {
  const channel: ChannelMeta = { ...(await lookupMeta(opts)), id: opts.channelId };
  const cursors = ctx.store.connectorEvents;
  const at = { connector: 'slack', tenantId: ctx.tenantId, channelId: opts.channelId } as const;
  // Before the first page, so a stopped import has still closed a channel that Slack calls private.
  const isPublic = isPublicConnectorScope(scopeFromChannel(channel));
  const moved = (await cursors.setChannelScope?.(at, isPublic)) ?? 0;
  if (moved > 0) opts.onScope?.(isPublic, moved);
  const resumeFrom: string | null = await cursors.cursor(at);
  const bound = laterTs(resumeFrom, opts.sinceTs);
  if (resumeFrom && opts.sinceTs && resumeFrom > opts.sinceTs) {
    log.warn(
      `slack backfill: the saved cursor ${resumeFrom} is later than --since; starting at the cursor.`,
    );
  }
  if (bound && bound !== resumeFrom) await cursors.saveCursor(at, bound);
  const stored = await storedAlready(ctx, opts);
  const counts = opts.counts ?? newSlackImportCounts();
  const latestTs = await takeHistory(
    { ctx, opts, channel, counts, ...stored, read: new Set() },
    bound,
  );
  // Only at the end: Slack sends the newest page first, so a cursor saved midway would skip the older ones.
  if (latestTs) await cursors.saveCursor(at, latestTs);
  return counts;
}
