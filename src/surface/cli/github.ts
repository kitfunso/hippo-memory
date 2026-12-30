/** `hippo github` subcommands, split out of cli.ts so tests can import them without triggering
 * main(); the verb table in verbs/health.ts dispatches to handleGitHub. */

import {
  envGitHubAllowUnknownInstallationFallback,
  envGitHubWebhookSecret,
} from '../../base/util/env.js';
import { adminActor } from '../../api/index.js';
import {
  backfillRepo,
  githubTime,
  syntheticRepository,
  type BackfillResult,
} from '../connectors/github/backfill.js';
import { scopeFromRepository } from '../connectors/github/scope.js';
import { backfillLessons } from '../connectors/github/lesson-backfill.js';
import { ingestPushLessons } from '../connectors/github/lessons.js';
import {
  noRedirectGitHubFetcher,
  realGitHubCommitFetcher,
  realGitHubFetcher,
  type GitHubTokenSource,
} from '../connectors/github/octokit-client.js';
import { listDlq } from '../connectors/dlq.js';
import { githubDlq, replayGithubDlqEntry, type IngestHook } from '../connectors/github/dlq.js';
import { ingestEvent, githubEventRef, type IngestEvent } from '../connectors/github/ingest.js';
import { NO_TRUSTED_USER_IDS } from '../connectors/github/transform.js';
import { handleCommentDeleted } from '../connectors/github/deletion.js';
import { computeDeletionKey } from '../connectors/github/signature.js';
import {
  githubPreviousSecret,
  githubSiteFromEnv,
  githubTrustedUserIds,
} from '../connectors/github/webhook.js';
import { isGitHubRepoFullName } from '../connectors/github/ref.js';
import { printGitHubBackfillUsage } from './usage.js';
import { payloadFromSite, payloadHost, type GitHubSite } from '../connectors/github/site.js';
import {
  isGitHubIssueEvent,
  isGitHubIssueCommentEvent,
  isGitHubPullRequestEvent,
  isGitHubPullRequestReviewCommentEvent,
  isGitHubPushEvent,
  type GitHubPushEvent,
} from '../connectors/github/types.js';
import type { JsonValue } from '../../base/util/json.js';
import {
  newImportCounts,
  type ConnectorContext,
  type ImportCounts,
  type WaitingKind,
} from '../connectors/ingest.js';
import {
  type CliFlags,
  type CommandContext,
  boolFlag,
  sinceMsFlag,
  stringFlag,
} from './flag-values.js';
import { printDlqRows, runDlqReplay } from './dlq-replay.js';
import { cliConnectorSource, type ConnectorSource } from './connector-source.js';
import {
  githubAuthFromEnv,
  GitHubAuthSettingError,
  type GitHubAuth,
  type GitHubAuthInput,
} from './github-auth.js';
import { CliExit } from './exit.js';
import { errorFields, errorMessage, log, plainLine } from '../../base/util/log.js';
import { parseOptionalMemoryId, type MemoryId } from '../../base/memory/memory-id.js';
import { truncateCodePointSafe } from '../../base/util/code-point-cut.js';

/** Map a parsed envelope + eventName header to an IngestEvent; null for unknown event types or
 * shapes failing the type guards. */
function parsedToIngestEvent(parsed: JsonValue, eventName: string): IngestEvent | null {
  if (eventName === 'issues' && isGitHubIssueEvent(parsed, eventName)) {
    return { eventName: 'issues', payload: parsed };
  }
  if (eventName === 'issue_comment' && isGitHubIssueCommentEvent(parsed, eventName)) {
    return { eventName: 'issue_comment', payload: parsed };
  }
  if (eventName === 'pull_request' && isGitHubPullRequestEvent(parsed, eventName)) {
    return { eventName: 'pull_request', payload: parsed };
  }
  if (
    eventName === 'pull_request_review_comment' &&
    isGitHubPullRequestReviewCommentEvent(parsed, eventName)
  ) {
    return { eventName: 'pull_request_review_comment', payload: parsed };
  }
  return null;
}

/** `--max` as a whole positive count; undefined (no cap) when absent or not one. */
function maxPerStreamFlag(flags: CliFlags): number | undefined {
  const maxRaw = stringFlag(flags, 'max');
  if (maxRaw === undefined) return undefined;
  const parsed = Number(maxRaw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

/** GITHUB_ENTERPRISE_URL's site; a bad value exits 2 with its reason, as a missing token does. */
function githubSiteOrExit(): GitHubSite {
  try {
    return githubSiteFromEnv();
  } catch (e) {
    console.error(errorMessage(e));
    throw new CliExit(2);
  }
}

function githubAuthOrExit(input: GitHubAuthInput): GitHubAuth {
  try {
    return githubAuthFromEnv(input);
  } catch (e) {
    if (!(e instanceof GitHubAuthSettingError)) throw e;
    console.error(e.message);
    throw new CliExit(2);
  }
}

interface LessonPassInput {
  readonly repo: string;
  readonly source: GitHubTokenSource;
  readonly sinceIso: string | undefined;
  readonly site: GitHubSite;
  readonly review: boolean;
  readonly counts: ImportCounts;
}

async function runLessonPass(
  ctx: ConnectorContext,
  input: LessonPassInput,
  result: BackfillResult,
): Promise<void> {
  try {
    const lessons = await backfillLessons(ctx, {
      repoFullName: input.repo,
      listFetcher: noRedirectGitHubFetcher,
      commitFetcher: realGitHubCommitFetcher,
      tokenSource: input.source,
      sinceIso: input.sinceIso,
      site: input.site,
      review: input.review,
      counts: input.counts,
    });
    console.log(JSON.stringify({ ...result, lessons, counts: input.counts }, null, 2));
  } catch (e) {
    console.log(JSON.stringify({ ...result, lessons: null, counts: input.counts }, null, 2));
    throw e;
  }
}

const WAITING_WORDS: readonly (readonly [WaitingKind, string, string])[] = [
  ['lesson', 'lesson', 'lessons'],
  ['outside-author', 'from outside writers', 'from outside writers'],
  ['instruction', 'that reads as an instruction', 'that read as an instruction'],
];

const waitingTotal = (counts: ImportCounts): number =>
  Object.values(counts.waiting).reduce((sum, n) => sum + n, 0);

/** A run that stops in the streams prints no JSON, so this line is where its counts show. */
function tellStopped(counts: ImportCounts): void {
  console.error(
    `Stopped part way: ${counts.added} added, ${counts.known} already known, ` +
      `${waitingTotal(counts)} waiting for review.`,
  );
}

/** The facts go to stderr, so stdout stays JSON; a caller with `report` words its own next step. */
function tellImport(report: ConnectorSource['report'], counts: ImportCounts, scope: string): void {
  const total = waitingTotal(counts);
  if (!report && counts.added + counts.known > 0) {
    // A plain recall leaves out every private scope, and the import files under one.
    console.error(`Stored under ${scope}. Read it: hippo recall "<words>" --scope ${scope}`);
  }
  if (total > 0) {
    const parts = WAITING_WORDS.filter(([kind]) => counts.waiting[kind] > 0).map(
      ([kind, one, many]) => `${counts.waiting[kind]} ${counts.waiting[kind] === 1 ? one : many}`,
    );
    console.error(`${total} ${total === 1 ? 'waits' : 'wait'} for review: ${parts.join(', ')}.`);
    if (!report) {
      console.error(
        'See them: hippo quarantine list. Release them: hippo quarantine approve <id> [<id> ...]',
      );
    }
  }
  report?.({ kind: 'imported', ...counts });
}

async function backfillGitHub(source: ConnectorSource, flags: CliFlags): Promise<void> {
  const repo = stringFlag(flags, 'repo');
  if (repo === undefined || !isGitHubRepoFullName(repo)) {
    printGitHubBackfillUsage();
    throw new CliExit(2);
  }
  const lessons = boolFlag(flags, 'lessons');
  const review = boolFlag(flags, 'review');
  if (review && !lessons) {
    console.error('--review needs --lessons.');
    throw new CliExit(2);
  }
  const site = githubSiteOrExit();
  const { route, source: tokenSource } = githubAuthOrExit({ site, repoFullName: repo });
  console.error(`GitHub auth: ${route}`);
  const maxPerStream = maxPerStreamFlag(flags);
  const sinceMs = sinceMsFlag(flags);
  const sinceIso = sinceMs === undefined ? undefined : githubTime(new Date(sinceMs));
  const trustedUserIds = githubTrustedUserIds();

  const ctx = source.context(adminActor('cli:github-backfill'));
  const counts = newImportCounts();
  try {
    const result = await backfillRepo(ctx, {
      repoFullName: repo,
      fetcher: realGitHubFetcher,
      tokenSource,
      maxPerStream,
      sinceIso,
      site,
      trustedUserIds,
      counts,
    });
    if (lessons) {
      const pass = { repo, source: tokenSource, sinceIso, site, review, counts };
      await runLessonPass(ctx, pass, result);
    } else {
      console.log(JSON.stringify({ ...result, counts }, null, 2));
    }
  } catch (e) {
    console.error('backfill failed:', errorMessage(e));
    tellStopped(counts);
    // The user has the reason already: only a debug log repeats it, with the stack.
    log.debug(`github backfill failed: ${errorMessage(e)}`, errorFields(e));
    throw new CliExit(3);
  } finally {
    tellImport(source.report, counts, scopeFromRepository(syntheticRepository(repo), site.host));
  }
}

export async function listGitHubDlq(source: ConnectorSource): Promise<void> {
  await printDlqRows(
    (limit) => listDlq(githubDlq, source.store(), { tenantId: source.tenantId, limit }),
    (it) =>
      `${it.id}\t${it.bucket}\t${it.tenantId}\t${plainLine(it.eventName ?? '-')}\t${it.receivedAt}\t` +
      plainLine(it.error),
  );
}

const PAYLOAD_PREVIEW_CHARS = 200;

/** A parked payload that is not JSON, naming the command and the start of the text so the
 * operator can find the row. */
export class GitHubPayloadParseError extends Error {
  constructor(command: string, rawPayload: string, cause: unknown) {
    const start = JSON.stringify(truncateCodePointSafe(rawPayload, PAYLOAD_PREVIEW_CHARS));
    super(`${command}: payload is not valid JSON (${errorMessage(cause)}); starts with ${start}`, {
      cause,
    });
    this.name = 'GitHubPayloadParseError';
  }
}

export function parseParkedPayload(rawPayload: string): JsonValue {
  try {
    return JSON.parse(rawPayload);
  } catch (err) {
    throw new GitHubPayloadParseError('hippo github dlq replay', rawPayload, err);
  }
}

async function replayPush(
  ctx: ConnectorContext,
  payload: GitHubPushEvent,
  deliveryId: string,
  site: GitHubSite,
): Promise<{ memoryId: MemoryId | null }> {
  const { memoryIds } = await ingestPushLessons(ctx, payload, { site, deliveryId });
  return { memoryId: parseOptionalMemoryId(memoryIds[0] ?? null) };
}

function reingestParkedDelivery(site: GitHubSite, trustedUserIds: ReadonlySet<number>): IngestHook {
  const { host, ownsBareRefs } = site;
  return async (innerCtx, args) => {
    const parsed = parseParkedPayload(args.rawPayload);
    if (args.eventName === 'push' && isGitHubPushEvent(parsed, 'push')) {
      return replayPush(innerCtx, parsed, args.deliveryId, site);
    }
    const event = parsedToIngestEvent(parsed, args.eventName);
    if (!event) {
      return { memoryId: null };
    }
    if (event.eventName !== 'pull_request' && event.payload.action === 'deleted') {
      const artifactRef = githubEventRef(event, host);
      const gone = event.eventName === 'issues' ? event.payload.issue : event.payload.comment;
      const idempotencyKey = computeDeletionKey(artifactRef, gone.updated_at ?? null);
      const r = await handleCommentDeleted(innerCtx, {
        artifactRef,
        idempotencyKey,
        deliveryId: args.deliveryId,
        eventName: event.eventName,
        ownsBareRefs,
      });
      return r.archivedCount > 0 ? { status: 'archived', memoryId: null } : { memoryId: null };
    }
    const r = await ingestEvent(innerCtx, {
      event,
      rawBody: args.rawPayload,
      deliveryId: args.deliveryId,
      host,
      ownsBareRefs,
      trustedUserIds: payloadFromSite(host, payloadHost(parsed))
        ? trustedUserIds
        : NO_TRUSTED_USER_IDS,
    });
    return { memoryId: parseOptionalMemoryId(r.memoryId) };
  };
}

export async function replayGitHubDlq(
  source: ConnectorSource,
  args: readonly string[],
  flags: CliFlags,
): Promise<void> {
  const site = githubSiteOrExit();
  const trustedUserIds = githubTrustedUserIds();
  const ctx = source.context(adminActor('cli:github-dlq-replay'));
  await runDlqReplay('github', args[0], flags, (id, force) =>
    replayGithubDlqEntry(ctx, id, {
      force,
      webhookSecret: envGitHubWebhookSecret(),
      previousSecret: githubPreviousSecret(),
      ingestHook: reingestParkedDelivery(site, trustedUserIds),
      site,
      allowUnknownInstallationFallback: envGitHubAllowUnknownInstallationFallback(),
    }),
  );
}

export async function runGitHub(
  source: ConnectorSource,
  args: readonly string[],
  flags: CliFlags,
): Promise<void> {
  const sub = args[0];
  if (sub === 'backfill') {
    await backfillGitHub(source, flags);
    return;
  }
  if (sub === 'dlq' && args[1] === 'list') {
    await listGitHubDlq(source);
    return;
  }
  if (sub === 'dlq' && args[1] === 'replay') {
    await replayGitHubDlq(source, args.slice(2), flags);
    return;
  }
  console.error('Usage: hippo github <backfill|dlq list|dlq replay <id> [--force]> [...]');
  throw new CliExit(1);
}

export function handleGitHub({ hippoRoot, tenantId, args, flags }: CommandContext): Promise<void> {
  return runGitHub(cliConnectorSource(hippoRoot, tenantId), args, flags);
}
