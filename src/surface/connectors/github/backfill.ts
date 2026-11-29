/** Paginated backfill of the GitHub issues, issue-comments and PR-review-comments streams, each with its own HWM.
 *  An HWM (high-water mark) is saved only after its stream fully drains, so a crash in stream 2 keeps stream 1.
 *  `repository.private` is left undefined (REST lists omit it), so scopeFromRepository falls through to private. */

import type { ConnectorContext } from '../ingest.js';
import { ingestEvent, type IngestEvent } from './ingest.js';
import { githubRepoKey } from './ref.js';
import { GITHUB_COM, type GitHubSite } from './site.js';
import type { GitHubFetcher, GitHubTokenSource } from './octokit-client.js';
import type { RateLimitInfo } from './ratelimit.js';
import type {
  GitHubIssueEvent,
  GitHubIssueCommentEvent,
  GitHubPullRequestReviewCommentEvent,
  GitHubRepository,
  GitHubSender,
} from './types.js';
import { type JsonValue, isJsonObject } from '../../../base/util/json.js';
import { tryParseUrl } from '../../../base/util/net.js';
import { MINUTE_MS } from '../../../base/util/time.js';
import type { CursorKey, GitHubStream } from '../../../base/ports/store/connectors.js';

export interface BackfillOptions {
  /** e.g. 'acme/repo'. */
  repoFullName: string;
  fetcher: GitHubFetcher;
  /** Asked before every request; a PAT goes in through staticTokenSource. */
  tokenSource: GitHubTokenSource;
  /** Optional cap on items per stream. Useful for tests. */
  maxPerStream?: number;
  /** First-run `--since`; seeds all three HWMs, keeping any HWM a stream already saved. */
  sinceIso?: string;
  /** sleep ms — injectable so tests don't actually wait. */
  sleepMs?: (ms: number) => Promise<void>;
  /** github.com unless the caller passes GITHUB_ENTERPRISE_URL's site. */
  site?: GitHubSite;
  /** GitHub user ids GITHUB_TRUSTED_USER_IDS vouches for; the CLI reads it. */
  trustedUserIds?: ReadonlySet<number>;
}

export interface BackfillStreamCounts {
  issues: number;
  issueComments: number;
  prReviewComments: number;
}

export interface BackfillResult {
  ingested: BackfillStreamCounts;
  pages: BackfillStreamCounts;
}

/** Build a synthetic `repository` from the known repo full name, because REST list items often omit it.
 *  `private` stays undefined so scopeFromRepository falls through to private. */
export function syntheticRepository(repoFullName: string): GitHubRepository {
  const [owner, name] = repoFullName.split('/');
  return {
    full_name: repoFullName,
    name: name ?? repoFullName,
    owner: { login: owner ?? repoFullName },
    // private intentionally omitted — fail-safe to private scope.
  };
}

/** Parse the trailing issue/PR number from a REST API URL, e.g. .../issues/42 -> 42. */
function parseTrailingNumber(url: string | undefined): number | null {
  if (!url) return null;
  const m = url.match(/\/(\d+)(?:\?.*)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

interface IssuesItem {
  number: number;
  title: string;
  body: string | null;
  user: GitHubSender;
  author_association?: string;
  updated_at?: string;
  pull_request?: unknown;
}

interface IssueCommentItem {
  id: number;
  body: string | null;
  user: GitHubSender;
  author_association?: string;
  updated_at?: string;
  issue_url?: string;
}

interface PrReviewCommentItem {
  id: number;
  body: string | null;
  user: GitHubSender;
  author_association?: string;
  updated_at?: string;
  pull_request_url?: string;
}

function isGitHubUser(x: JsonValue | undefined): x is Record<string, JsonValue> & GitHubSender {
  return isJsonObject(x) && typeof x.login === 'string' && typeof x.id === 'number';
}

function isIssuesItem(x: JsonValue): x is JsonValue & IssuesItem {
  if (!isJsonObject(x)) return false;
  if (typeof x.number !== 'number') return false;
  if (typeof x.title !== 'string') return false;
  return isGitHubUser(x.user);
}

function isCommentItem(x: JsonValue): x is JsonValue & (IssueCommentItem | PrReviewCommentItem) {
  if (!isJsonObject(x)) return false;
  if (typeof x.id !== 'number') return false;
  return isGitHubUser(x.user);
}

/** Drain one stream end-to-end, pausing on rate-limit and throwing on any other fetch error so
 * the caller leaves the HWM unchanged. Callers MUST NOT advance the HWM when drained=false, or a
 * capped run would skip the unfetched tail. */
interface DrainStreamOptions {
  readonly toIngestEvent: (item: JsonValue) => IngestEvent | null;
  readonly fetcher: GitHubFetcher;
  readonly tokenSource: GitHubTokenSource;
  readonly sleep: (ms: number) => Promise<void>;
  readonly maxItems?: number;
  readonly host: string | undefined;
  readonly ownsBareRefs: boolean;
  readonly trustedUserIds?: ReadonlySet<number>;
}

/** The next page's URL. A link to another origin or with credentials throws, so the token never
 * leaves the server the backfill started on and no link text is printed. */
export function sameOriginNext(next: string | null, origin: string): string | null {
  if (next === null) return null;
  const link = tryParseUrl(next);
  if (link !== undefined && (link.username !== '' || link.password !== '')) {
    throw new Error('GitHub next-page link carries credentials; backfill stopped');
  }
  const nextOrigin = link?.origin ?? '(not a URL)';
  if (nextOrigin !== origin) {
    throw new Error(`GitHub next-page link leaves ${origin} for ${nextOrigin}; backfill stopped`);
  }
  return next;
}

async function drainStream(
  ctx: ConnectorContext,
  url0: string,
  options: DrainStreamOptions,
): Promise<{ ingested: number; pages: number; maxUpdatedAt: string | null; drained: boolean }> {
  const { toIngestEvent, maxItems } = options;
  const origin = new URL(url0).origin;
  let url: string | null = url0;
  let ingested = 0;
  let pages = 0;
  let maxUpdatedAt: string | null = null;

  while (url) {
    const pageUrl = url;
    const page = await fetchPastRateLimit(
      (token) => options.fetcher({ url: pageUrl, token }),
      options,
    );
    pages++;

    for (const item of page.items) {
      // Track updated_at on EVERY item, before the toIngestEvent filter, so PR-only pages don't
      // loop forever.
      const updatedAt = itemUpdatedAt(item);
      if (updatedAt && (!maxUpdatedAt || updatedAt > maxUpdatedAt)) {
        maxUpdatedAt = updatedAt;
      }

      const evt = toIngestEvent(item);
      if (!evt) continue;
      if (await ingestBackfillItem(ctx, item, evt, updatedAt, options)) ingested++;

      if (maxItems && ingested >= maxItems) {
        // Capped mid-stream: caller MUST NOT advance the HWM (drained=false).
        return { ingested, pages, maxUpdatedAt, drained: false };
      }
    }

    url = sameOriginNext(page.next, origin);
  }

  return { ingested, pages, maxUpdatedAt, drained: true };
}

function itemUpdatedAt(item: JsonValue): string | null {
  // SAFETY: updated_at is GitHub's ISO-timestamp field on every item shape this stream returns.
  return isJsonObject(item) ? ((item.updated_at as string | undefined) ?? null) : null;
}

/** True when the item counts toward the stream's ingested total. */
async function ingestBackfillItem(
  ctx: ConnectorContext,
  item: JsonValue,
  evt: IngestEvent,
  updatedAt: string | null,
  options: Pick<DrainStreamOptions, 'host' | 'ownsBareRefs' | 'trustedUserIds'>,
): Promise<boolean> {
  const r = await ingestEvent(ctx, {
    event: evt,
    rawBody: JSON.stringify(item),
    deliveryId: `backfill:${ctx.tenantId}:${updatedAt ?? ''}`,
    host: options.host,
    ownsBareRefs: options.ownsBareRefs,
    trustedUserIds: options.trustedUserIds,
  });
  return r.status === 'ingested' || r.status === 'skipped';
}

// A reset hours away must fail the run for a later rerun; sleeping through it would hold the
// process for the whole window.
const MAX_RATE_LIMIT_ATTEMPTS = 5;
const MAX_RATE_LIMIT_WAIT_MS = 10 * MINUTE_MS;

/** Runs one request, asking the token source before each attempt and pausing while GitHub rate
 * limits it; throws when the limit outlasts the attempts or the wait cap. */
export async function fetchPastRateLimit<T extends { readonly rateLimit: RateLimitInfo }>(
  fetchOnce: (token: string) => Promise<T>,
  opts: Pick<DrainStreamOptions, 'tokenSource' | 'sleep'>,
): Promise<T> {
  const { tokenSource, sleep } = opts;
  let waitedMs = 0;
  for (let attempt = 1; ; attempt++) {
    const reply = await fetchOnce(await tokenSource());
    if (reply.rateLimit.reason === 'none') return reply;
    const waitMs = reply.rateLimit.sleepSeconds * 1000;
    if (attempt >= MAX_RATE_LIMIT_ATTEMPTS || waitedMs + waitMs > MAX_RATE_LIMIT_WAIT_MS) {
      const resetAt = new Date(Date.now() + waitMs).toISOString();
      throw new Error(
        `GitHub rate limit still active after ${attempt} attempts and ${Math.round(waitedMs / 1000)}s waited; resets at ${resetAt}`,
      );
    }
    await sleep(waitMs);
    waitedMs += waitMs;
  }
}

function issueItemToEvent(item: JsonValue, repository: GitHubRepository): IngestEvent | null {
  if (!isIssuesItem(item)) return null;
  // /issues returns PRs too; skip them.
  if (item.pull_request) return null;
  const payload: GitHubIssueEvent = {
    action: 'opened',
    repository,
    issue: {
      number: item.number,
      title: item.title,
      body: item.body ?? null,
      user: { login: item.user.login, id: item.user.id },
      author_association: item.author_association,
      updated_at: item.updated_at,
    },
  };
  return { eventName: 'issues', payload };
}

function issueCommentItemToEvent(
  item: JsonValue,
  repository: GitHubRepository,
): IngestEvent | null {
  if (!isCommentItem(item)) return null;
  // SAFETY: this closure only runs against the /issues/comments stream, so every item isCommentItem
  // validates is an IssueCommentItem; a missing issue_url is handled below.
  const c = item as IssueCommentItem;
  const issueNumber = parseTrailingNumber(c.issue_url);
  if (issueNumber === null) return null;
  const payload: GitHubIssueCommentEvent = {
    action: 'created',
    repository,
    issue: { number: issueNumber },
    comment: {
      id: c.id,
      body: c.body ?? null,
      user: { login: c.user.login, id: c.user.id },
      author_association: c.author_association,
      updated_at: c.updated_at,
    },
  };
  return { eventName: 'issue_comment', payload };
}

function prReviewCommentItemToEvent(
  item: JsonValue,
  repository: GitHubRepository,
): IngestEvent | null {
  if (!isCommentItem(item)) return null;
  // SAFETY: this closure only runs against the /pulls/comments stream, so every item isCommentItem
  // validates is a PrReviewCommentItem; a missing pull_request_url is handled below.
  const c = item as PrReviewCommentItem;
  const prNumber = parseTrailingNumber(c.pull_request_url);
  if (prNumber === null) return null;
  const payload: GitHubPullRequestReviewCommentEvent = {
    action: 'created',
    repository,
    pull_request: { number: prNumber },
    comment: {
      id: c.id,
      body: c.body ?? null,
      user: { login: c.user.login, id: c.user.id },
      author_association: c.author_association,
      updated_at: c.updated_at,
    },
  };
  return { eventName: 'pull_request_review_comment', payload };
}

const GITHUB_STREAMS: readonly GitHubStream[] = ['issues', 'issueComments', 'prReviewComments'];

const hwmOf = (
  ctx: ConnectorContext,
  opts: BackfillOptions,
  site: GitHubSite,
  stream: GitHubStream,
): CursorKey => ({
  connector: 'github',
  tenantId: ctx.tenantId,
  repo: githubRepoKey(opts.repoFullName, site.host),
  stream,
});

/** Each stream's HWM, after a first run's `--since` seeds the ones no run saved. */
async function resumeFrom(
  ctx: ConnectorContext,
  opts: BackfillOptions,
  site: GitHubSite,
): Promise<Record<GitHubStream, string | null>> {
  const events = ctx.store.connectorEvents;
  const { sinceIso } = opts;
  if (sinceIso) {
    for (const stream of GITHUB_STREAMS) {
      await events.saveCursor(hwmOf(ctx, opts, site, stream), sinceIso, { keepSaved: true });
    }
  }
  const since = (stream: GitHubStream) => events.cursor(hwmOf(ctx, opts, site, stream));
  return {
    issues: await since('issues'),
    issueComments: await since('issueComments'),
    prReviewComments: await since('prReviewComments'),
  };
}

/** Drains one stream, then persists its HWM only when the stream ran to the end. */
async function backfillStream(
  ctx: ConnectorContext,
  opts: BackfillOptions,
  site: GitHubSite,
  sleep: (ms: number) => Promise<void>,
  stream: {
    url: string;
    name: GitHubStream;
    toIngestEvent: (item: JsonValue) => IngestEvent | null;
  },
): Promise<{ ingested: number; pages: number }> {
  const res = await drainStream(ctx, stream.url, {
    toIngestEvent: stream.toIngestEvent,
    fetcher: opts.fetcher,
    tokenSource: opts.tokenSource,
    sleep,
    maxItems: opts.maxPerStream,
    host: site.host,
    ownsBareRefs: site.ownsBareRefs,
    trustedUserIds: opts.trustedUserIds,
  });
  // A capped run (--max) must leave the HWM at its previous value so the next run re-fetches the
  // unprocessed tail.
  if (res.drained && res.maxUpdatedAt) {
    await ctx.store.connectorEvents.saveCursor(
      hwmOf(ctx, opts, site, stream.name),
      res.maxUpdatedAt,
    );
  }
  return { ingested: res.ingested, pages: res.pages };
}

export async function backfillRepo(
  ctx: ConnectorContext,
  opts: BackfillOptions,
): Promise<BackfillResult> {
  const sleep = opts.sleepMs ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const site = opts.site ?? GITHUB_COM;
  const cursors = await resumeFrom(ctx, opts, site);
  const repository = syntheticRepository(opts.repoFullName);
  const { apiBase } = site;

  const result: BackfillResult = {
    ingested: { issues: 0, issueComments: 0, prReviewComments: 0 },
    pages: { issues: 0, issueComments: 0, prReviewComments: 0 },
  };

  const issuesRes = await backfillStream(ctx, opts, site, sleep, {
    url:
      `${apiBase}/repos/${opts.repoFullName}/issues?state=all&per_page=100` +
      (cursors.issues ? `&since=${encodeURIComponent(cursors.issues)}` : ''),
    name: 'issues',
    toIngestEvent: (item) => issueItemToEvent(item, repository),
  });
  result.ingested.issues = issuesRes.ingested;
  result.pages.issues = issuesRes.pages;

  const commentsRes = await backfillStream(ctx, opts, site, sleep, {
    url:
      `${apiBase}/repos/${opts.repoFullName}/issues/comments?per_page=100` +
      (cursors.issueComments ? `&since=${encodeURIComponent(cursors.issueComments)}` : ''),
    name: 'issueComments',
    toIngestEvent: (item) => issueCommentItemToEvent(item, repository),
  });
  result.ingested.issueComments = commentsRes.ingested;
  result.pages.issueComments = commentsRes.pages;

  const prCommentsRes = await backfillStream(ctx, opts, site, sleep, {
    url:
      `${apiBase}/repos/${opts.repoFullName}/pulls/comments?per_page=100` +
      (cursors.prReviewComments ? `&since=${encodeURIComponent(cursors.prReviewComments)}` : ''),
    name: 'prReviewComments',
    toIngestEvent: (item) => prReviewCommentItemToEvent(item, repository),
  });
  result.ingested.prReviewComments = prCommentsRes.ingested;
  result.pages.prReviewComments = prCommentsRes.pages;

  return result;
}
