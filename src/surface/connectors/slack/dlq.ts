import { adminActor } from '../../../api/index.js';
import type { ConnectorContext } from '../ingest.js';
import {
  replayParked,
  type ConnectorDlq,
  type Reingest,
  type ReplayResult,
  type SignatureRefusal,
} from '../dlq.js';
import { routeMessage } from './dispatch.js';
import { resolveTenant, type RouteFallback } from '../tenant-route.js';
import { verifySlackSignature } from './signature.js';
import {
  isSlackEventEnvelope,
  isSlackMessageEvent,
  ownTeam,
  type SlackEventEnvelope,
} from './types.js';
import { parseOptionalMemoryId } from '../../../base/memory/memory-id.js';
import type { JsonValue } from '../../../base/util/json.js';
import { YEAR_S } from '../../../base/util/time.js';
import type {
  SlackDlqBucket as DlqBucket,
  SlackDlqItem as DlqItem,
  SlackDlqInsert,
} from '../../../base/ports/store/connectors.js';

export type { DlqBucket, DlqItem };

/** Slack's dead-letter table; `teamId` and `slackTimestamp` are the columns only it has. */
export const slackDlq: ConnectorDlq<
  'slack',
  Pick<SlackDlqInsert, 'teamId' | 'slackTimestamp'>,
  DlqBucket
> = {
  connector: 'slack',
  letter: (row) => ({ connector: 'slack', ...row }),
};

export interface ReplayDlqOptions {
  /** Skip signature verification when the row's signature/timestamp are missing or stale. */
  force?: boolean;
  /** Current signing secret. If omitted, signature check is skipped (force-only path). */
  signingSecret?: string;
  /** Now (unix seconds) override for tests. */
  now?: number;
  /** Skew window override for tests. */
  skewSeconds?: number;
  /** The SLACK_ALLOW_UNKNOWN_TEAM_FALLBACK escape hatch, as the CLI read it. */
  allowUnknownTeamFallback?: boolean;
}

type ReplayContext = Pick<
  ConnectorContext,
  'tenantId' | 'store' | 'reach' | 'config' | 'infra' | 'callers' | 'detached'
>;

export async function replaySlackDlqEntry(
  ctx: ReplayContext,
  id: number,
  opts: ReplayDlqOptions = {},
): Promise<ReplayResult> {
  return replayParked<'slack', JsonValue & SlackEventEnvelope>(
    {
      dlq: slackDlq,
      refuseSignature: (row) => refuseSignature(row, opts),
      isEnvelope: isSlackEventEnvelope,
      notEnvelope: 'not an event_callback envelope',
      reingest: (_row, envelope) =>
        reingest(ctx, envelope, {
          hostTenant: ctx.tenantId,
          allowUnknown: opts.allowUnknownTeamFallback === true,
        }),
    },
    ctx.store,
    { tenantId: ctx.tenantId, id, force: opts.force === true },
  );
}

/** A missing signature or timestamp refuses even without a secret; a mismatch needs the current
 * secret to show. */
function refuseSignature(row: DlqItem, opts: ReplayDlqOptions): SignatureRefusal | null {
  if (!row.signature || !row.slackTimestamp) {
    return {
      status: 'sig_missing',
      reason:
        'row has no signature/timestamp (legacy, or redacted before storing); pass --force to replay',
    };
  }
  if (!opts.signingSecret) return null;
  const ok = verifySlackSignature({
    rawBody: row.rawPayload,
    signature: row.signature,
    timestamp: row.slackTimestamp,
    signingSecret: opts.signingSecret,
    now: opts.now,
    // Replays happen long after the fact, so give them a wider skew unless overridden.
    skewSeconds: opts.skewSeconds ?? YEAR_S,
  });
  if (ok) return null;
  return {
    status: 'sig_fail',
    reason:
      'signature did not verify against current SLACK_SIGNING_SECRET; pass --force to replay anyway',
  };
}

async function reingest(
  { store, reach, config, infra, callers, detached }: ReplayContext,
  envelope: JsonValue & SlackEventEnvelope,
  fallback: RouteFallback,
): Promise<Reingest> {
  const teamId = ownTeam(envelope);
  const tenantId = await resolveTenant(store, { connector: 'slack', teamId }, fallback);
  if (!tenantId) {
    return {
      ok: false,
      status: 'unroutable',
      reason: `team_id ${teamId} still unroutable`,
    };
  }
  const inner = envelope.event;
  if (!isSlackMessageEvent(inner)) {
    return { ok: false, status: 'unhandled', reason: 'unhandled inner event type' };
  }

  const replayCtx: ConnectorContext = {
    tenantId,
    actor: adminActor('connector:slack:replay'),
    store,
    reach,
    config,
    infra,
    callers,
    detached,
  };
  const r = await routeMessage(replayCtx, envelope, inner);
  return { ok: true, status: r.status, memoryId: parseOptionalMemoryId(r.memoryId ?? null) };
}
