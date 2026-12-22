// SessionStart after a compaction, for a caller on another machine: the owner's fresh snapshot for
// this session, as the local hook prints it.
import type { Context, ContextWith, EntryContext } from '../../api/types.js';
import {
  COMPACT_RESUME_EVENT_CONTENT_CAP,
  COMPACT_RESUME_MAX_AGE_MS,
  compactResumeText,
} from '../../api/context/context-render.js';
import { bookTokenUse, ledgerReachOf } from '../../api/ledger-db.js';
import { notePrivateRead } from '../../api/private-reads.js';
import { errorMessage, log, errorFields } from '../../base/util/log.js';
import type { CallerProject } from '../../api/prompt-hook.js';
import type { Sessions, SessionEvent } from '../../base/ports/store/sessions.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { truncateCodePointSafe } from '../../base/util/code-point-cut.js';
import { bindCaller, callerInHoldout } from './caller-session.js';
import type { CallerHookOutput } from './pre-compact-caller.js';
import { withEntryInfra } from '../entry-infra.js';

export interface CallerCompactResumeRequest {
  readonly sessionId: string;
  readonly project: CallerProject;
  /** The SessionStart payload's source; only 'compact' restores. */
  readonly source: string;
}

export async function compactResumeForCaller(
  given: EntryContext<ContextWith<'sessions'>>,
  req: CallerCompactResumeRequest,
): Promise<CallerHookOutput> {
  const ctx = withEntryInfra(given);
  const key = await bindCaller(ctx, req.sessionId, req.project);
  if (req.source !== 'compact' || (await callerInHoldout(ctx, req.sessionId))) {
    return { stdout: '' };
  }
  const { sessions } = ctx.store;
  const ambient = { maxAgeMs: COMPACT_RESUME_MAX_AGE_MS };
  const snapshot = await sessions.loadSnapshot(ctx.tenantId, { ambient }, key);
  // One owner's concurrent sessions must not cross-restore; a snapshot with no session still
  // restores, as on the local path.
  if (snapshot === null || (snapshot.sessionId !== null && snapshot.sessionId !== req.sessionId)) {
    return { stdout: '' };
  }
  const trail = await sessionTrail(ctx, sessions, snapshot.sessionId);
  await notePrivateRead(ctx, [snapshot, ...trail]);
  const text = compactResumeText(snapshot, trail);
  await bookTokenUse(
    {
      tenantId: ctx.tenantId,
      sessionId: req.sessionId,
      surface: 'compact_resume',
      event: 'inject',
      items: 1,
      tokens: estimateTokens(text),
    },
    ledgerReachOf(ctx, true),
  );
  return { stdout: text };
}

/** A bad trail row costs the trail, not the snapshot. */
async function sessionTrail(
  ctx: Context,
  sessions: Sessions,
  sessionId: string | null,
): Promise<SessionEvent[]> {
  if (!sessionId) return [];
  try {
    const events = await sessions.read(ctx.tenantId, 'event', { sessionId });
    return events.map((e) => ({
      ...e,
      content: truncateCodePointSafe(e.content, COMPACT_RESUME_EVENT_CONTENT_CAP),
    }));
  } catch (err) {
    log.warn(`compact-resume: trail skipped: ${errorMessage(err)}`, errorFields(err));
    return [];
  }
}
