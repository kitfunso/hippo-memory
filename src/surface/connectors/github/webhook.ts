import {
  envGitHubAllowUnknownInstallationFallback,
  envGitHubEnterpriseBareRefsHost,
  envGitHubEnterpriseUrl,
  envGitHubTrustedUserIds,
  envGitHubWebhookSecret,
  envGitHubWebhookSecretPrevious,
  envGitHubWebhookSecretPreviousUntil,
  envTenant,
} from '../../../base/util/env.js';
import type { ServerResponse } from 'node:http';
import { DAY_MS } from '../../../base/util/time.js';
import { isWellFormedGitHubSignature, verifyGitHubSignature } from './signature.js';
import { GITHUB_PREVIOUS, previousSecretInForce, warnIfOpenEnded } from '../previous-secret.js';
import {
  isGitHubWebhookEnvelope,
  isGitHubIssueEvent,
  isGitHubIssueCommentEvent,
  isGitHubPullRequestEvent,
  isGitHubPullRequestReviewCommentEvent,
  isGitHubPushEvent,
  type GitHubPushEvent,
  type GitHubWebhookEnvelope,
} from './types.js';
import {
  githubEventRef,
  ingestEvent as ingestGitHubEvent,
  type IngestEvent as GitHubIngestEvent,
} from './ingest.js';
import {
  headerHost,
  fromSite,
  hostMismatch,
  parseGitHubEnterpriseUrl,
  payloadHost,
  payloadMismatch,
  type GitHubSite,
} from './site.js';
import { NO_TRUSTED_USER_IDS } from './transform.js';
import { handleCommentDeleted as handleGitHubCommentDeleted } from './deletion.js';
import { ingestPushLessons } from './lessons.js';
import { parkInDlq } from '../dlq.js';
import { githubDlq, type DlqBucket } from './dlq.js';
import { routingOf, routingOfParsed, type DlqRouting } from './routing.js';
import { resolveTenant } from '../tenant-route.js';
import { computeDeletionKey as computeGitHubDeletionKey } from './signature.js';
import { HttpError } from '../../../base/errors/http-errors.js';
import {
  JSON_HEADERS,
  isHeaderString,
  closeIfBodyUnread,
  readWebhookBody,
  type WebhookRequest,
} from '../../http/http-util.js';
import { type JsonValue, tryParseJson } from '../../../base/util/json.js';
import type { ConnectorContext, WebhookPorts } from '../ingest.js';
import { log } from '../../../base/util/log.js';
import { DeliveryHeldError } from '../../../base/errors/delivery-held.js';
import { DeliveryHold } from '../delivery-hold.js';
import type { OnSourceAccessChange } from '../source-access.js';

/** GITHUB_WEBHOOK_SECRET_PREVIOUS while its rotation window is open, for the webhook and the DLQ
 * replay alike. */
export function githubPreviousSecret(): string | undefined {
  return previousSecretInForce(
    GITHUB_PREVIOUS,
    envGitHubWebhookSecretPrevious(),
    envGitHubWebhookSecretPreviousUntil(),
  );
}

/** The GitHub site GITHUB_ENTERPRISE_URL names, for the webhook, the backfill and the DLQ replay
 * alike; throws on a value that is not a GHES root URL. */
export function githubSiteFromEnv(): GitHubSite {
  return parseGitHubEnterpriseUrl(envGitHubEnterpriseUrl(), envGitHubEnterpriseBareRefsHost());
}

export function warnGitHubPreviousSecretOpen(): void {
  warnIfOpenEnded(
    GITHUB_PREVIOUS,
    envGitHubWebhookSecretPrevious(),
    envGitHubWebhookSecretPreviousUntil(),
  );
}

const USER_ID = /^[1-9][0-9]*$/;

/** GITHUB_TRUSTED_USER_IDS for the webhook, the DLQ replay and backfill alike. It throws on an entry that is
 * not an id, such as a login: dropping it would hold the person the operator meant to trust. */
export function githubTrustedUserIds(): ReadonlySet<number> {
  const entries = (envGitHubTrustedUserIds() ?? '').split(',').map((entry) => entry.trim());
  const bad = entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.length > 0)
    .filter(({ entry }) => !USER_ID.test(entry) || !Number.isSafeInteger(Number(entry)));
  if (bad.length > 0) {
    // No entry is quoted: any of them may be a secret pasted into the wrong variable.
    const named = bad.map(({ index }) => `entry ${index + 1}`).join(', ');
    throw new Error(
      `GITHUB_TRUSTED_USER_IDS has entries that are not numeric GitHub user ids: ${named}; ` +
        'get each id with: gh api users/<login> --jq .id',
    );
  }
  return new Set(entries.filter((entry) => entry.length > 0).map(Number));
}

/** Reads the raw body and refuses it unless the signature matches the current or the previous
 * secret. */
async function readSignedBody(
  request: WebhookRequest,
  secret: string,
  sigStr: string,
): Promise<string> {
  const rawBytes = await readWebhookBody(request);
  const previousSecret = githubPreviousSecret();
  if (
    !verifyGitHubSignature({
      rawBody: rawBytes,
      signature: sigStr,
      webhookSecret: secret,
      previousSecret,
    })
  ) {
    throw new HttpError(401, 'invalid GitHub signature');
  }
  return rawBytes.toString('utf8');
}

export async function handleGitHubEventsWebhook(
  request: WebhookRequest,
  ports: WebhookPorts,
): Promise<void> {
  const { req, res, opts } = request;
  const secret = envGitHubWebhookSecret();
  if (!secret) return refuseUnconfigured(request);
  const { sigStr, eventName, deliveryId, enterpriseHost } = readGitHubHeaders(req);

  if (sigStr === null || !isWellFormedGitHubSignature(sigStr)) {
    closeIfBodyUnread(request);
    throw new HttpError(401, 'invalid GitHub signature');
  }
  const rawBody = await readSignedBody(request, secret, sigStr);

  try {
    await routeSignedDelivery({
      hippoRoot: opts.hippoRoot,
      ...ports,
      res,
      rawBody,
      eventName,
      deliveryId,
      enterpriseHost,
      site: githubSiteFromEnv(),
      signature: sigStr,
      hold: holdFor(ports.store, sigStr),
      onSourceAccessChange: opts.onSourceAccessChange,
    });
  } catch (err) {
    if (err instanceof DeliveryHeldError) throw new HttpError(409, 'duplicate X-GitHub-Delivery');
    throw err;
  }
}

function refuseUnconfigured(request: WebhookRequest): void {
  closeIfBodyUnread(request);
  request.res.writeHead(404, JSON_HEADERS);
  request.res.end(JSON.stringify({ error: 'not found' }));
}

/** Each GitHub header, or null unless it came as a single string. */
interface GitHubHeaders {
  readonly sigStr: string | null;
  readonly eventName: string | null;
  readonly deliveryId: string | null;
  readonly enterpriseHost: string | null;
}

function readGitHubHeaders(req: WebhookRequest['req']): GitHubHeaders {
  const sigHdr = req.headers['x-hub-signature-256'];
  const eventHdr = req.headers['x-github-event'];
  const deliveryHdr = req.headers['x-github-delivery'];
  const enterpriseHdr = req.headers['x-github-enterprise-host'];
  return {
    sigStr: isHeaderString(sigHdr) ? sigHdr : null,
    eventName: isHeaderString(eventHdr) ? eventHdr : null,
    deliveryId: isHeaderString(deliveryHdr) ? deliveryHdr : null,
    enterpriseHost: isHeaderString(enterpriseHdr) ? enterpriseHdr : null,
  };
}

// GitHub signs no timestamp, so a captured delivery verifies forever. The event log keeps each
// idempotency key for good, so the signature hold must not run out first: a century outlives any
// store, and the sweep never reaches it.
const REPLAY_HOLD_MS = 36_500 * DAY_MS;

const holdFor = (store: WebhookPorts['store'], key: string): DeliveryHold =>
  new DeliveryHold(store, {
    connector: 'github',
    key,
    nowMs: Date.now(),
    ttlMs: REPLAY_HOLD_MS,
  });

const ALLOWED_EVENTS: ReadonlySet<string> = new Set([
  'issues',
  'issue_comment',
  'pull_request',
  'pull_request_review_comment',
  'push',
]);

const ACCESS_EVENTS: ReadonlySet<string> = new Set([
  'member',
  'membership',
  'organization',
  'team',
  'team_add',
  'repository',
]);

type SignedEnvelope = JsonValue & GitHubWebhookEnvelope;

interface SignedDelivery extends WebhookPorts {
  hippoRoot: string;
  res: ServerResponse;
  rawBody: string;
  eventName: string | null;
  deliveryId: string | null;
  enterpriseHost: string | null;
  site: GitHubSite;
  signature: string;
  hold: DeliveryHold;
  onSourceAccessChange: OnSourceAccessChange | undefined;
}

async function parkAndAck(
  d: SignedDelivery,
  park: DlqRouting & { tenantId: string | null; error: string; bucket: DlqBucket },
): Promise<void> {
  const row = {
    tenantId: park.tenantId,
    rawPayload: d.rawBody,
    error: park.error,
    bucket: park.bucket,
    eventName: d.eventName,
    deliveryId: d.deliveryId,
    signature: d.signature,
    installationId: park.installationId,
    repoFullName: park.repoFullName,
  };
  await parkInDlq(githubDlq, d.store, row, d.hold);
  await d.hold.answer(d.res, 200, { ok: true, status: 'dlq' });
}

let warnedEnterpriseUnset = false;

async function parkedForHost(d: SignedDelivery): Promise<boolean> {
  const sent = headerHost(d.enterpriseHost);
  if (d.site.host === undefined) {
    if (sent !== undefined && !warnedEnterpriseUnset) {
      warnedEnterpriseUnset = true;
      log.warn(
        `GitHub Enterprise delivery from ${sent}, but GITHUB_ENTERPRISE_URL is unset; ` +
          'its refs, tags and scope carry no host',
      );
    }
    return false;
  }
  const parsed = tryParseJson(d.rawBody);
  const payloadSays = payloadHost(parsed);
  const error =
    hostMismatch(sent, d.site) ??
    (payloadSays === undefined ? null : payloadMismatch(sent, payloadSays, d.site));
  if (error === null) return false;
  log.warn(`github webhook: parked delivery ${d.deliveryId ?? '-'} as host_mismatch: ${error}`);
  await parkByPayload(d, parsed, { error, bucket: 'host_mismatch' });
  return true;
}

async function routeSignedDelivery(d: SignedDelivery): Promise<void> {
  // First of every park, so a delivery from the wrong server never parks as unroutable or
  // parse_error, which a replay could then store under this server's keys.
  if (d.eventName !== 'ping' && (await parkedForHost(d))) return;

  const body = await parseEnvelopeOrPark(d);
  if (body === null || d.deliveryId === null) return;

  const routing = routingOf(body);

  const resolvedTenant = await resolveGitHubTenant(d, routing);
  if (resolvedTenant === null) {
    await parkAndAck(d, {
      ...routing,
      tenantId: null,
      error: `unroutable: installation_id=${routing.installationId ?? '(none)'} repo=${routing.repoFullName ?? '(none)'}`,
      bucket: 'unroutable',
    });
    return;
  }

  if (await answeredAccessChange(d, resolvedTenant, routing)) return;

  const ctx: ConnectorContext = {
    tenantId: resolvedTenant,
    actor: { subject: 'connector:github', role: 'admin' },
    store: d.store,
    config: d.config,
    infra: d.infra,
    reach: d.reach,
  };
  if (await dispatchGitHubEvent({ d, ctx, body, deliveryId: d.deliveryId, routing })) return;

  // Header allow-listed but body shape didn't satisfy the matching guard.
  await parkAndAck(d, {
    ...routing,
    tenantId: resolvedTenant,
    error: `body shape did not match X-GitHub-Event=${d.eventName}`,
    bucket: 'parse_error',
  });
}

const isAccessEvent = (eventName: string | null): boolean =>
  eventName !== null && ACCESS_EVENTS.has(eventName);

async function answeredAccessChange(
  d: SignedDelivery,
  tenantId: string,
  routing: DlqRouting,
): Promise<boolean> {
  const tell = d.onSourceAccessChange;
  if (tell === undefined || !isAccessEvent(d.eventName)) return false;
  // These bodies carry no time, so two true events can hold the same bytes: the delivery id tells
  // them apart. The hold comes first, so a repeated delivery tells nothing.
  const hold = holdFor(d.store, `${d.signature}:${d.deliveryId}`);
  await hold.answer(d.res, 200, { ok: true, status: 'access' });
  // Loaded here, so a command that never takes a webhook does not load it.
  const { tellSourceAccess } = await import('../source-access.js');
  await tellSourceAccess(tell, { tenantId, connector: 'github', source: routing.repoFullName });
  return true;
}

// Fail closed on multi-tenant installs with unknown routing - same policy as Slack.
function resolveGitHubTenant(d: SignedDelivery, routing: DlqRouting): Promise<string | null> {
  return resolveTenant(
    d.store,
    { connector: 'github', ...routing },
    {
      hostTenant: envTenant(),
      allowUnknown: envGitHubAllowUnknownInstallationFallback(),
    },
  );
}

function routingInText(rawBody: string): DlqRouting {
  const installation = rawBody.match(/"installation"\s*:\s*\{[^}]*"id"\s*:\s*(\d+)/);
  const repo = rawBody.match(/"full_name"\s*:\s*"([^"]+)"/);
  return { installationId: installation?.[1] ?? null, repoFullName: repo?.[1] ?? null };
}

async function parkByPayload(
  d: SignedDelivery,
  parsed: JsonValue | undefined,
  park: { error: string; bucket: DlqBucket },
): Promise<void> {
  const routing = routingOfParsed(parsed);
  const tenantId = await resolveGitHubTenant(d, routing);
  const columns = parsed === undefined ? routingInText(d.rawBody) : routing;
  await parkAndAck(d, { ...columns, tenantId, ...park });
}

async function parseEnvelopeOrPark(d: SignedDelivery): Promise<SignedEnvelope | null> {
  const parsed = tryParseJson(d.rawBody);
  const parkRaw = async (error: string, bucket: DlqBucket): Promise<null> => {
    await parkByPayload(d, parsed, { error, bucket });
    return null;
  };

  if (d.deliveryId === null) return parkRaw('missing X-GitHub-Delivery header', 'parse_error');

  if (d.eventName === 'ping') {
    await d.hold.answer(d.res, 200, { pong: true });
    return null;
  }

  const access = d.onSourceAccessChange !== undefined && isAccessEvent(d.eventName);
  if (d.eventName === null || !(ALLOWED_EVENTS.has(d.eventName) || access)) {
    return parkRaw(`unhandled event: ${d.eventName ?? '(missing X-GitHub-Event)'}`, 'unhandled');
  }

  if (parsed === undefined) return parkRaw('invalid JSON', 'parse_error');

  if (!isGitHubWebhookEnvelope(parsed)) {
    return parkRaw('not a GitHub webhook envelope', 'parse_error');
  }
  return parsed;
}

interface DispatchGitHubEventOptions {
  readonly d: SignedDelivery;
  readonly ctx: ConnectorContext;
  readonly body: SignedEnvelope;
  readonly deliveryId: string;
  readonly routing: DlqRouting;
}

async function answerCommentDeleted(
  d: SignedDelivery,
  ctx: ConnectorContext,
  action: Extract<DeliveryAction, { kind: 'archive-comment' }>,
  deliveryId: string,
): Promise<void> {
  const idempotencyKey = computeGitHubDeletionKey(action.artifactRef, action.updatedAt);
  const r = await handleGitHubCommentDeleted(ctx, {
    artifactRef: action.artifactRef,
    idempotencyKey,
    deliveryId,
    eventName: action.eventName,
    ownsBareRefs: d.site.ownsBareRefs,
    deliveryHold: d.hold,
  });
  await d.hold.answer(d.res, 200, { ok: true, status: r.status, archivedCount: r.archivedCount });
}

async function dispatchGitHubEvent({
  d,
  ctx,
  body,
  deliveryId,
  routing,
}: DispatchGitHubEventOptions): Promise<boolean> {
  const action = deliveryAction(d.eventName, body, d.site.host);
  if (action === null) return false;

  if (action.kind === 'manual-review') {
    await parkAndAck(d, {
      ...routing,
      tenantId: ctx.tenantId,
      error: 'issues.deleted requires manual review',
      bucket: 'unhandled',
    });
  } else if (action.kind === 'archive-comment') {
    await answerCommentDeleted(d, ctx, action, deliveryId);
  } else if (action.kind === 'push-lessons') {
    await answerPush(d, ctx, action.payload, deliveryId);
  } else {
    const r = await ingestGitHubEvent(ctx, {
      event: action.event,
      rawBody: d.rawBody,
      deliveryId,
      host: d.site.host,
      ownsBareRefs: d.site.ownsBareRefs,
      trustedUserIds: fromSite(d.site, headerHost(d.enterpriseHost), payloadHost(body))
        ? githubTrustedUserIds()
        : NO_TRUSTED_USER_IDS,
      deliveryHold: d.hold,
    });
    await d.hold.answer(d.res, 200, { ok: true, status: r.status, memoryId: r.memoryId });
  }
  return true;
}

async function answerPush(
  d: SignedDelivery,
  ctx: ConnectorContext,
  payload: GitHubPushEvent,
  deliveryId: string,
): Promise<void> {
  const { ingested } = await d.hold.first(() =>
    ingestPushLessons(ctx, payload, { site: d.site, deliveryId }),
  );
  await d.hold.answer(d.res, 200, {
    ok: true,
    status: ingested > 0 ? 'ingested' : 'skipped',
    lessons: ingested,
  });
}

type DeliveryAction =
  | { kind: 'ingest'; event: GitHubIngestEvent }
  | { kind: 'push-lessons'; payload: GitHubPushEvent }
  | { kind: 'archive-comment'; eventName: string; artifactRef: string; updatedAt: string | null }
  | { kind: 'manual-review' };

function commentDeletedAction(
  event: Extract<GitHubIngestEvent, { eventName: 'issue_comment' | 'pull_request_review_comment' }>,
  host: string | undefined,
): DeliveryAction {
  return {
    kind: 'archive-comment',
    eventName: event.eventName,
    artifactRef: githubEventRef(event, host),
    updatedAt: event.payload.comment.updated_at ?? null,
  };
}

function deliveryAction(
  eventName: string | null,
  body: SignedEnvelope,
  host: string | undefined,
): DeliveryAction | null {
  if (eventName === 'issues' && isGitHubIssueEvent(body, 'issues')) {
    if (body.action === 'deleted') return { kind: 'manual-review' };
    return { kind: 'ingest', event: { eventName: 'issues', payload: body } };
  }

  if (eventName === 'issue_comment' && isGitHubIssueCommentEvent(body, 'issue_comment')) {
    if (body.action === 'deleted') {
      return commentDeletedAction({ eventName: 'issue_comment', payload: body }, host);
    }
    return { kind: 'ingest', event: { eventName: 'issue_comment', payload: body } };
  }

  if (eventName === 'pull_request' && isGitHubPullRequestEvent(body, 'pull_request')) {
    return { kind: 'ingest', event: { eventName: 'pull_request', payload: body } };
  }

  if (
    eventName === 'pull_request_review_comment' &&
    isGitHubPullRequestReviewCommentEvent(body, 'pull_request_review_comment')
  ) {
    if (body.action === 'deleted') {
      return commentDeletedAction(
        { eventName: 'pull_request_review_comment', payload: body },
        host,
      );
    }
    return { kind: 'ingest', event: { eventName: 'pull_request_review_comment', payload: body } };
  }

  if (eventName === 'push' && isGitHubPushEvent(body, 'push')) {
    return { kind: 'push-lessons', payload: body };
  }
  return null;
}
