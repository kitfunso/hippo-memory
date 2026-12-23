import { BadRequestError } from '../../base/errors/api-errors.js';
import {
  sharedStoreOf,
  type Context,
  type ContextWith,
  type EntryContext,
} from '../../api/types.js';
import type { HandoffEvidence } from '../../base/session/handoff.js';
import type { CallerProject } from '../../api/prompt-hook.js';
import { bindCaller, checkedWorkingState } from './caller-session.js';
import { snapshotFields, type WorkingState } from '../../base/session/working-state.js';
import { withEntryInfra } from '../entry-infra.js';
import { withEntryReach } from '../entry-reach.js';
import { captureScope } from '../../api/private-reads.js';
import {
  bookSessionEvidence,
  type EvidenceBooking,
  type EvidenceSession,
  type SessionEvidence,
} from '../../api/session-links.js';
import { payloadRuntime } from '../../api/delivery/delivery-event.js';
import type { JsonValue } from '../../base/util/json.js';
import { FINGERPRINT_HEX_CHARS } from '../../base/util/token-text.js';
import { errorClassFields, log } from '../../base/util/log.js';
import {
  githubArtifactRef,
  isGitHubRepoFullName,
  isPlainGitHubHost,
  parseGitHubArtifactRef,
} from '../connectors/github/ref.js';

export type CallerEvidence = Pick<HandoffEvidence, 'gitRef' | 'dirtyTree' | 'testStatus'>;

export interface CallerSessionEndRequest {
  readonly sessionId: string;
  readonly project: CallerProject;
  /** Read off the transcript at session end; the handoff's source when the owner has no snapshot
   * for the session. */
  readonly workingState: WorkingState | null;
  /** The git state the caller saw when the session ended. */
  readonly evidence: CallerEvidence | null;
  /** The github:// refs of the pull requests the session created; the first 100 good ones are
   * booked when the owner's delivery ledger is on. */
  readonly links?: readonly string[];
  /** The `blockHash` of each UserPromptSubmit block the transcript showed, in transcript order;
   * the first 1000 good ones confirm the ledger rows that sent those blocks. */
  readonly seen?: readonly string[];
  /** The session-end hook payload the caller received; the runtime it shows is stamped on the
   * booked rows, as on a forwarded prompt's row. */
  readonly payload?: Readonly<Record<string, JsonValue>>;
}

export interface CallerSessionEndResult {
  /** False when nothing was written: no state to write from, an earlier handoff covers the
   * session, as on a retry, or what the session read keeps it from being saved. */
  readonly handoffWritten: boolean;
  /** True when there was state to write and what the session read kept it from being saved. */
  readonly withheld?: true;
  readonly snapshotsClosed: number;
  /** Session-link rows booked; a link booked by an earlier call is not counted again. */
  readonly linksBooked: number;
  /** Delivery-confirm rows booked; a confirmation booked by an earlier call is not counted again. */
  readonly confirmed: number;
  /** Items of `links` and `seen` left out: not a pull request ref or a block hash, or past the
   * cap. */
  readonly dropped: number;
}

const LINKS_CAP = 100;
const SEEN_CAP = 1000;
const REF_MAX_CHARS = 512;
const BLOCK_HASH = new RegExp(`^[0-9a-f]{${FINGERPRINT_HEX_CHARS}}$`);

const isStringItem = <T>(item: T): item is T & string => typeof item === 'string';

function isPullRef(item: string): boolean {
  if (item.length > REF_MAX_CHARS) return false;
  const ref = parseGitHubArtifactRef(item);
  return (
    ref !== null &&
    ref.item.kind === 'pull' &&
    (ref.host === undefined || isPlainGitHubHost(ref.host)) &&
    Number.isSafeInteger(ref.item.number) &&
    isGitHubRepoFullName(ref.repoFullName) &&
    githubArtifactRef(ref.repoFullName, ref.item, ref.host) === item
  );
}

const isBlockHash = (item: string): boolean => BLOCK_HASH.test(item);

interface Kept {
  readonly items: string[] | undefined;
  readonly dropped: number;
}

function keptItems(
  given: readonly string[] | undefined,
  cap: number,
  good: (item: string) => boolean,
  unique: boolean,
): Kept {
  if (given === undefined || given === null) return { items: undefined, dropped: 0 };
  if (!Array.isArray(given)) return { items: undefined, dropped: 1 };
  const valid = given.filter((item) => isStringItem(item) && good(item));
  const distinct = unique ? [...new Set(valid)] : valid;
  const items = distinct.slice(0, cap);
  return { items, dropped: given.length - valid.length + distinct.length - items.length };
}

const TEST_STATUSES: ReadonlySet<string> = new Set(['pass', 'fail', 'unknown']);

/** Only the three fields a caller may send: `derivedFrom` is the handoff writer's to set. */
function checkedEvidence(evidence: CallerEvidence | null): CallerEvidence | null {
  if (evidence === null) return null;
  const { gitRef = null, dirtyTree = null, testStatus = null } = evidence;
  // `git rev-parse HEAD` gives 40 hex, or 64 in a SHA-256 repository.
  if (gitRef !== null && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(gitRef)) {
    throw new BadRequestError('evidence gitRef: 40 or 64 lowercase hex characters or null');
  }
  if (dirtyTree !== null && dirtyTree !== true && dirtyTree !== false) {
    throw new BadRequestError('evidence dirtyTree: true, false or null');
  }
  if (testStatus !== null && !TEST_STATUSES.has(testStatus)) {
    throw new BadRequestError('evidence testStatus: pass, fail, unknown or null');
  }
  return { gitRef, dirtyTree, testStatus };
}

/**
 * Call on a session's final end only, since it closes the snapshot. A failed close throws so the
 * sender retries, and the retry writes no second handoff.
 */
export async function sessionEndHandoffForCaller(
  given: EntryContext<ContextWith<'sessions'>>,
  req: CallerSessionEndRequest,
): Promise<CallerSessionEndResult> {
  const ctx = withEntryInfra(given);
  const state = checkedWorkingState(req.workingState);
  const evidence = checkedEvidence(req.evidence);
  const links = keptItems(req.links, LINKS_CAP, isPullRef, true);
  const seen = keptItems(req.seen, SEEN_CAP, isBlockHash, false);
  const runtime = payloadRuntime(
    req.payload === undefined ? undefined : JSON.stringify(req.payload),
  );
  const key = await bindCaller(ctx, req.sessionId, req.project);
  const { sessions } = ctx.store;
  const { save, scope } = await captureScope(ctx, req.sessionId, req.project);
  const sessionEnd = {
    sessionId: req.sessionId,
    evidence,
    derived: state === null ? null : snapshotFields(state),
    scope,
  };
  const handoff = save ? await sessions.save(ctx.tenantId, 'handoff', { sessionEnd }, key) : null;
  const close = { status: 'session-ended', sessionId: req.sessionId };
  const snapshotsClosed = await sessions.clear(ctx.tenantId, 'snapshot', close, key);
  const dropped = links.dropped + seen.dropped;
  const written = { handoffWritten: handoff !== null, snapshotsClosed, dropped };
  const result: typeof written & Pick<CallerSessionEndResult, 'withheld'> =
    !save && sessionEnd.derived !== null ? { ...written, withheld: true } : written;
  if (links.items === undefined && seen.items === undefined) {
    return { ...result, linksBooked: 0, confirmed: 0 };
  }
  const booked = await bookEvidenceBestEffort(
    ctx,
    { sessionId: req.sessionId, runtime },
    { links: links.items ?? [], seen: seen.items },
    dropped,
  );
  return { ...result, linksBooked: booked.linksBooked, confirmed: booked.confirmed };
}

async function bookEvidenceBestEffort(
  ctx: Context,
  session: EvidenceSession,
  evidence: SessionEvidence,
  dropped: number,
): Promise<Pick<EvidenceBooking, 'linksBooked' | 'confirmed'>> {
  try {
    const reached = await withEntryReach(ctx, sharedStoreOf(ctx) ? true : undefined);
    const booked = await bookSessionEvidence(reached, session, evidence);
    log.info(`caller session end: ${booked.line}, ${dropped} items dropped`);
    return booked;
  } catch (error) {
    log.warn('caller session end: session evidence not booked', errorClassFields(error));
    return { linksBooked: 0, confirmed: 0 };
  }
}
