// GitHub event ingest, once per idempotency key. The key comes from the event's own content, never
// from the unsigned X-GitHub-Delivery header, so a replay cannot get past it by rotating the
// delivery id. The pre-check is only the fast path: the store logs the key in the memory's own
// transaction, which is what holds when two workers race.

import type { ConnectorRememberOptions } from '../../../api/index.js';
import { isQuarantineScope, isSuperseded } from '../../../base/memory/liveness.js';
import type { MemoryEntry } from '../../../base/memory/entry.js';
import type { ConnectorEvent } from '../../../base/ports/store.js';
import { vetSecrets } from '../../../base/util/secret-detect.js';
import { instructionIn } from '../../../domain/trust/instruction-detect.js';
import { removingUnderSummaries } from '../../../domain/trust/reject-flow.js';
import {
  markSkipped,
  rememberWithEventLog,
  type ConnectorContext,
  type IngestResult,
} from '../ingest.js';
import type { DeliveryHold } from '../delivery-hold.js';
import { githubArtifactRef, legacyGitHubRef, type GitHubItem } from './ref.js';
import { computeIdempotencyKey } from './signature.js';
import {
  NO_TRUSTED_USER_IDS,
  issueEventToRememberOpts,
  issueCommentEventToRememberOpts,
  pullRequestEventToRememberOpts,
  prReviewCommentEventToRememberOpts,
} from './transform.js';
import type {
  GitHubIssueEvent,
  GitHubIssueCommentEvent,
  GitHubPullRequestEvent,
  GitHubPullRequestReviewCommentEvent,
} from './types.js';

/** Discriminated union of the four event shapes V1 ingests; eventName MUST equal the X-GitHub-Event header, since
 *  computeIdempotencyKey folds it into the dedupe key. */
export type IngestEvent =
  | { eventName: 'issues'; payload: GitHubIssueEvent }
  | { eventName: 'issue_comment'; payload: GitHubIssueCommentEvent }
  | { eventName: 'pull_request'; payload: GitHubPullRequestEvent }
  | { eventName: 'pull_request_review_comment'; payload: GitHubPullRequestReviewCommentEvent };

export interface IngestInput {
  event: IngestEvent;
  rawBody: string;
  deliveryId: string;
  host?: string;
  ownsBareRefs?: boolean;
  trustedUserIds?: ReadonlySet<number>;
  deliveryHold?: DeliveryHold;
}

function transformEvent(
  event: IngestEvent,
  host: string | undefined,
  trusted: ReadonlySet<number>,
): ConnectorRememberOptions | null {
  switch (event.eventName) {
    case 'issues':
      return issueEventToRememberOpts(event.payload, host, trusted);
    case 'issue_comment':
      return issueCommentEventToRememberOpts(event.payload, host, trusted);
    case 'pull_request':
      return pullRequestEventToRememberOpts(event.payload, host, trusted);
    case 'pull_request_review_comment':
      return prReviewCommentEventToRememberOpts(event.payload, host, trusted);
  }
}

function eventItem(event: IngestEvent): GitHubItem {
  switch (event.eventName) {
    case 'issues':
      return { kind: 'issue', number: event.payload.issue.number };
    case 'issue_comment':
      return {
        kind: 'issue_comment',
        number: event.payload.issue.number,
        commentId: event.payload.comment.id,
      };
    case 'pull_request':
      return { kind: 'pull', number: event.payload.pull_request.number };
    case 'pull_request_review_comment':
      return {
        kind: 'review_comment',
        number: event.payload.pull_request.number,
        commentId: event.payload.comment.id,
      };
  }
}

/** The event's artifact_ref: the one transform.ts stores, the dedupe key hashes and a comment
 * deletion looks up, so backfill and webhook deliveries of one revision collapse onto one row. */
export function githubEventRef(event: IngestEvent, host: string | undefined): string {
  return githubArtifactRef(event.payload.repository?.full_name, eventItem(event), host);
}

function eventUpdatedAt(event: IngestEvent): string | null {
  switch (event.eventName) {
    case 'issues':
      return event.payload.issue.updated_at ?? null;
    case 'issue_comment':
      return event.payload.comment.updated_at ?? null;
    case 'pull_request':
      return event.payload.pull_request.updated_at ?? null;
    case 'pull_request_review_comment':
      return event.payload.comment.updated_at ?? null;
  }
}

/** The text as the write path stores it, so a masked secret does not read as a change. */
const storedText = (opts: ConnectorRememberOptions): string => vetSecrets(opts.content).content;

/** True when the write path will hold the text for review. */
function waits(opts: ConnectorRememberOptions): boolean {
  return !!opts.hold || instructionIn({ content: storedText(opts) }, opts.tags ?? []).flagged;
}

/** True while plain recall would lose the item: the new text waits for review, or comes from an import,
 * which names no privacy, over a public row. A repo made private takes its public text along. */
function keepsOldText(
  row: MemoryEntry,
  { payload }: IngestEvent,
  opts: ConnectorRememberOptions | null,
): boolean {
  if (opts === null || isQuarantineScope(row.scope)) return false;
  if (!row.scope?.startsWith('github:public:')) return waits(opts);
  const isPrivate = payload.repository?.private;
  return isPrivate === undefined || (!isPrivate && waits(opts));
}

/** True when an import, which names no privacy, stored the text and the event names another scope. */
function changesScope(
  row: MemoryEntry,
  { payload }: IngestEvent,
  opts: ConnectorRememberOptions,
): boolean {
  if (payload.repository?.private === undefined || row.scope === opts.scope) return false;
  return !isQuarantineScope(row.scope) && !isSuperseded(row) && !waits(opts);
}

interface Revision {
  readonly rowIds: readonly string[];
  readonly updatedAt: string | null;
  readonly from: IngestEvent;
  readonly opts: ConnectorRememberOptions | null;
}

/** Puts away the rows of earlier revisions, so an item has one live text, and hands their pin on to the new
 * one. Answers the newest row's id when the event brings nothing newer: the same words, or an older revision
 * that came late. */
async function replaceHeld(
  ctx: ConnectorContext,
  event: ConnectorEvent & { connector: 'github' },
  artifact: { artifactRef: string; legacyArtifactRef?: string },
  { rowIds, updatedAt, from, opts }: Revision,
): Promise<string | null> {
  const rows = await ctx.store.entriesByIds(rowIds, ctx.tenantId);
  if (rows.length === 0) return null;
  const newest = rows.reduce((a, b) => (Date.parse(b.validFrom) < Date.parse(a.validFrom) ? a : b));
  const late = Date.parse(updatedAt ?? '') < Date.parse(newest.validFrom);
  const same = opts !== null && newest.content === storedText(opts);
  if (late || (same && !changesScope(newest, from, opts))) return newest.id;
  const kept = rows.filter((row) => keepsOldText(row, from, opts));
  const gone = rows.filter((row) => !kept.includes(row));
  if (gone.length === 0) return null;
  const by = { tenantId: ctx.tenantId, actor: ctx.actor.subject };
  await removingUnderSummaries(ctx.store, { ...by, ownScope: null }, () =>
    ctx.store.connectorEvents.markEventSeen(
      { ...event, idempotencyKey: `${event.idempotencyKey}:edited` },
      {
        ...artifact,
        ...by,
        keepIds: kept.map((row) => row.id),
        reason: `source_edited:github:${event.eventName}:${event.deliveryId}`,
        unasked: true,
      },
    ),
  );
  if (opts && gone.some((row) => row.pinned)) opts.local = { pinned: true };
  return null;
}

export async function ingestEvent(
  ctx: ConnectorContext,
  input: IngestInput,
): Promise<IngestResult> {
  const events = ctx.store.connectorEvents;
  const { host, deliveryHold } = input;
  const ownsBareRefs = host !== undefined && input.ownsBareRefs === true;
  const updatedAt = eventUpdatedAt(input.event);
  const artifactRef = githubEventRef(input.event, host);
  const artifact = {
    artifactRef,
    legacyArtifactRef: ownsBareRefs ? legacyGitHubRef(artifactRef) : undefined,
  };
  const event = {
    connector: 'github',
    idempotencyKey: computeIdempotencyKey(artifactRef, updatedAt),
    deliveryId: input.deliveryId,
    eventName: input.event.eventName,
  } as const;

  const seen = await events.eventRecord(event, { ...artifact, tenantId: ctx.tenantId });
  if (seen.seen) return { status: 'duplicate', memoryId: seen.memoryId };

  if (ownsBareRefs) {
    const legacyKey = computeIdempotencyKey(githubEventRef(input.event, undefined), updatedAt);
    const legacy = await events.eventRecord({ ...event, idempotencyKey: legacyKey });
    if (legacy.seen) return { status: 'duplicate', memoryId: legacy.memoryId };
  }

  const opts = transformEvent(input.event, host, input.trustedUserIds ?? NO_TRUSTED_USER_IDS);
  if (seen.memoryId) {
    const rowIds = seen.rowIds ?? [seen.memoryId];
    const revision = { rowIds, updatedAt, from: input.event, opts };
    const kept = await replaceHeld(ctx, event, artifact, revision);
    if (kept) {
      await markSkipped(ctx, event, deliveryHold);
      return { status: 'duplicate', memoryId: kept };
    }
  }
  return rememberWithEventLog(ctx, event, opts, deliveryHold);
}
