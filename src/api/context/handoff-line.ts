// The one line that tells a new chat of another chat's handoff, once for each chat.
import type { SessionHandoff } from '../../base/session/handoff.js';
import { ledgerHome, ledgerLastSent, type LedgerReach } from '../ledger-db.js';
import type { ContextWith } from '../types.js';
import { handoffSectionText } from './context-render.js';

export interface NewChatLineOptions {
  readonly handoff: SessionHandoff;
  /** The hook payload's own id: a sub-agent has none. */
  readonly sessionId: string;
  readonly reach: LedgerReach;
}

/** The pointer line for another chat's handoff; null when this chat had it, has a handoff of its
 * own, or has no ledger that could keep "once". */
export async function newChatHandoffLine(
  ctx: Pick<ContextWith<never, 'sessions'>, 'tenantId' | 'store'>,
  { handoff, sessionId, reach }: NewChatLineOptions,
): Promise<string | null> {
  // A line that cannot be booked would come back at every prompt.
  if (reach.readOnly === true || ledgerHome(reach) === null) return null;
  // No answer in time (undefined) shows nothing too.
  const sent = await ledgerLastSent(ctx.tenantId, sessionId, 'hook_handoff', reach);
  if (sent !== null) return null;
  // A chat with work of its own is past its start, so another chat's news would land mid-way.
  const own = await ctx.store.sessions?.read(ctx.tenantId, 'handoff', { sessionId }, null);
  return own ? null : handoffSectionText(handoff, 'pointer').trimEnd();
}
