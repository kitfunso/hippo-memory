// The Asks group: the questions that waiting agents put to Keith, apart from cards.
import type { Ask, AskCreate, AskReply } from '../../records/ask.js';
import type { BoardCaller } from '../../records/board-caller.js';
import type { MethodEffects } from './effects.js';

export interface AskListQuery {
  /** Only the asks of this window, as the agent that asked reads them. */
  readonly sessionId?: string;
  /** Every ask, oldest first, whatever its status: the week measure counts the closed and the read. */
  readonly all?: boolean;
  readonly limit: number;
}

/** Who answers and how it is audited. */
export interface AskAnswerInput {
  readonly reply: AskReply;
  /** The tailnet login, or 'dashboard' for a ticket; stored with the answer. */
  readonly by: string;
  /** The audit actor of the write. */
  readonly actor: string;
}

/** `answered`: this call stored the answer. `taken`: an earlier answer or a close came first, and
 * `ask` holds it. `typed`: a gpu ask, which only Keith's own typing in the window answers. */
export interface AskAnswer {
  readonly outcome: 'answered' | 'taken' | 'typed';
  readonly ask: Ask;
}

export interface Asks {
  /** Rejects with NotFoundError for a `cardId` that is no card of the tenant. With a `caller`, its
   * audit row joins the write, and a window is refused with ForbiddenError when `sessionId` belongs
   * to another window of the tenant. */
  create(tenantId: string, input: AskCreate, caller?: BoardCaller): Promise<Ask>;
  /** The lane's asks, oldest first: open, or answered and not yet read by the waiter; `all` lifts that filter. */
  listOpen(tenantId: string, query: AskListQuery): Promise<Ask[]>;
  /** The first answer wins, in one write with its audit row; rejects with NotFoundError for an
   * unknown ask and with BadRequestError for a reply the ask does not take. */
  answer(tenantId: string, id: number, input: AskAnswerInput): Promise<AskAnswer>;
  /** One check by the agent's waiter: stamps `waiterAt` (at most once in 20 s) and, on an answered
   * ask, `pickedAt`; returns the ask. Rejects with NotFoundError for an unknown ask. */
  waiterCheck(tenantId: string, id: number): Promise<Ask>;
  /** The agent closes its own ask, as when Keith answered in its window. Only an open ask closes,
   * with an audit row that holds `reason`; any other ask comes back unchanged, so a close is safe to
   * repeat. Rejects with NotFoundError for an unknown ask, and with ForbiddenError for an open ask
   * when `windows` are known, none of them asked it and `anyWindow` is not true. */
  close(
    tenantId: string,
    id: number,
    input: BoardCaller & { readonly reason?: string; readonly anyWindow?: boolean },
  ): Promise<Ask>;
  /** Stamps `remindedAt` on an ask that is still open, has no reminder yet and is `afterMs` old; true
   * for the one call that stamped it, so an ask is reminded once, ever. */
  remind(tenantId: string, id: number, afterMs: number): Promise<boolean>;
}

/** What each Asks method does to the store; every adapter honours it. */
export const ASKS_EFFECTS = {
  create: 'write',
  listOpen: 'read',
  answer: 'write',
  waiterCheck: 'write',
  close: 'write',
  remind: 'write',
} as const satisfies MethodEffects<Asks>;
