// The Asks group: the questions that waiting agents put to Keith, apart from cards.
import type { Ask, AskCreate, AskReply } from '../../records/ask.js';
import type { MethodEffects } from './effects.js';

export interface AskListQuery {
  /** Only the asks of this window, as the agent that asked reads them. */
  readonly sessionId?: string;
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
  /** Rejects with NotFoundError for a `cardId` that is no card of the tenant. */
  create(tenantId: string, input: AskCreate): Promise<Ask>;
  /** The lane's asks, oldest first: open, or answered and not yet read by the waiter. */
  listOpen(tenantId: string, query: AskListQuery): Promise<Ask[]>;
  /** The first answer wins, in one write with its audit row; rejects with NotFoundError for an
   * unknown ask and with BadRequestError for a reply the ask does not take. */
  answer(tenantId: string, id: number, input: AskAnswerInput): Promise<AskAnswer>;
  /** One check by the agent's waiter: stamps `waiterAt` (at most once in 20 s) and, on an answered
   * ask, `pickedAt`; returns the ask. Rejects with NotFoundError for an unknown ask. */
  waiterCheck(tenantId: string, id: number): Promise<Ask>;
}

/** What each Asks method does to the store; every adapter honours it. */
export const ASKS_EFFECTS = {
  create: 'write',
  listOpen: 'read',
  answer: 'write',
  waiterCheck: 'write',
} as const satisfies MethodEffects<Asks>;
