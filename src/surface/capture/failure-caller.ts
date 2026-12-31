import { BadRequestError } from '../../base/errors/api-errors.js';
import type { ContextWith, EntryContext } from '../../api/types.js';
import { storeLesson, type LessonCaller } from './capture-error.js';
import { itemScopes } from '../../api/personal-items.js';
import { errorMessage, log, errorFields } from '../../base/util/log.js';
import type { CallerProject } from '../../api/prompt-hook.js';
import { scrubForSharing } from './share-scrub.js';
import { truncateCodePointSafe } from '../../base/util/limits.js';
import { assertRequestId, bindCaller } from './caller-session.js';
import { failureHash } from '../../base/records/failure-repeats.js';
import { FAILURE_TEXT_MAX_CHARS } from './failure-reading.js';
import type {
  CaptureErrorOutcome,
  FailureOutcome,
  RoutineRule,
} from '../../base/ports/store/rejections.js';
import type { ContinuityKey } from '../../base/ports/store/types.js';
import { withEntryInfra } from '../entry-infra.js';

type FailureSkip = Exclude<CaptureErrorOutcome, 'stored' | 'duplicate' | 'skipped-scope'>;

/** failureReport's reading of the payload, read on the caller's machine, plus the id its retries
 * carry. */
export interface CallerFailureRequest {
  readonly sessionId: string;
  readonly project: CallerProject;
  readonly tool: string | null;
  readonly text: string | null;
  readonly skip: FailureSkip | null;
  readonly rule: RoutineRule | null;
  readonly detailHash: string | null;
  readonly requestId: string;
}

export interface CallerFailureResult {
  readonly outcome: CaptureErrorOutcome;
  /** 1 when the lesson went to the caller's own memories. */
  readonly personal?: number;
}

const SKIPS = {
  'skipped-interrupt': true,
  'skipped-routine': true,
  'skipped-invalid': true,
} as const satisfies Record<FailureSkip, true>;
const ROUTINE_RULES = {
  declined: true,
  'os-permission': true,
  'no-match': true,
  'search-tool': true,
  'quiet-exit': true,
} as const satisfies Record<RoutineRule, true>;

type CheckedFailure =
  | { readonly skip: FailureSkip; readonly text: string | null }
  | { readonly skip: null; readonly text: string };

/** The shapes lessonFromFailure gives: text for a lesson or a routine skip, none for an interrupt or an unreadable
 *  payload, a rule only on a routine skip. */
function checkedFailure(req: CallerFailureRequest): CheckedFailure {
  assertRequestId(req.requestId);
  if (req.detailHash !== null && !/^[0-9a-f]{16}$/.test(req.detailHash)) {
    throw new BadRequestError('detail hash: 16 lowercase hex characters or null');
  }
  const { skip, text, rule } = req;
  if (skip !== null && !Object.hasOwn(SKIPS, skip)) {
    throw new BadRequestError('skip: skipped-interrupt, skipped-routine, skipped-invalid or null');
  }
  if (
    (skip === 'skipped-routine') !== (rule !== null) ||
    (rule !== null && !Object.hasOwn(ROUTINE_RULES, rule))
  ) {
    throw new BadRequestError('rule: a routine rule on skipped-routine, else null');
  }
  if (text === null || text.trim() === '') {
    if (skip === null || skip === 'skipped-routine') {
      throw new BadRequestError('text: required for a lesson or a routine skip');
    }
    return { skip, text: null };
  }
  if (skip === 'skipped-interrupt' || skip === 'skipped-invalid') {
    throw new BadRequestError('text: null for an interrupt or an unreadable failure');
  }
  if (text.length > FAILURE_TEXT_MAX_CHARS) {
    throw new BadRequestError(`text: at most ${FAILURE_TEXT_MAX_CHARS} characters`);
  }
  // Scrubbed again, as the caller's scrub is not trusted, and cut after it, as a mask can be longer
  // than what it hides.
  return { skip, text: truncateCodePointSafe(scrubForSharing(text), FAILURE_TEXT_MAX_CHARS) };
}

/** A lesson keeps the restricted scope of what its session read, the person's own included, or is
 * not saved. */
async function keepLesson(
  ctx: ContextWith<'sessions'> & Parameters<typeof storeLesson>[0],
  req: Pick<CallerFailureRequest, 'sessionId' | 'project'>,
  text: string,
  caller: Omit<LessonCaller, 'scope'>,
): Promise<CallerFailureResult> {
  const { save, scope, personal, unsaved } = await itemScopes(ctx, req, [text]);
  if (!save || unsaved) return { outcome: 'skipped-scope' };
  const at = personal ? personal.scope : scope;
  const outcome = await storeLesson(ctx, text, { ...caller, scope: at });
  return personal && outcome === 'stored' ? { outcome, personal: 1 } : { outcome };
}

export async function captureFailureForCaller(
  given: EntryContext<ContextWith<'failureLog' | 'lessonWrites' | 'sessions'>>,
  req: CallerFailureRequest,
): Promise<CallerFailureResult> {
  const ctx = withEntryInfra(given);
  const failure = checkedFailure(req);
  const key = await bindCaller(ctx, req.sessionId, req.project);
  const earlier = await ctx.store.failureLog.requestOutcome(
    ctx.tenantId,
    req.requestId,
    req.sessionId,
  );
  if (earlier !== null && earlier !== 'store-failed') return { outcome: earlier };
  let logged: FailureOutcome = 'store-failed';
  try {
    const caller = {
      actor: ctx.actor.subject,
      originProject: req.project.name,
      origins: key.project,
    };
    const result =
      failure.skip === null
        ? await keepLesson(ctx, req, failure.text, caller)
        : { outcome: failure.skip };
    logged = result.outcome;
    return result;
  } finally {
    await logOutcome(ctx, {
      req: { ...req, text: failure.text },
      key,
      outcome: logged,
      retried: earlier !== null,
    });
  }
}

interface LogOutcomeOptions {
  readonly req: CallerFailureRequest;
  readonly key: ContinuityKey;
  readonly outcome: FailureOutcome;
  readonly retried: boolean;
}

/** Runs after the outcome in its own try, so a log error never hides the store's error or its
 * outcome. */
async function logOutcome(
  ctx: ContextWith<'failureLog'>,
  { req, key, outcome, retried }: LogOutcomeOptions,
): Promise<void> {
  try {
    // The request id allows one row, so a retry rewrites the first try's outcome.
    if (retried) {
      await ctx.store.failureLog.settleOutcome(ctx.tenantId, req.requestId, outcome);
      return;
    }
    await ctx.store.failureLog.record({
      tenantId: ctx.tenantId,
      sessionId: req.sessionId,
      tool: req.tool,
      outcome,
      rule: req.rule,
      sigHash: req.text?.trim() ? failureHash(req.text) : null,
      detailHash: req.detailHash,
      ownerSubject: key.owner,
      originProject: req.project.name,
      requestId: req.requestId,
    });
  } catch (err) {
    log.warn(`capture-error: failure not logged: ${errorMessage(err)}`, errorFields(err));
  }
}
