// The card shapes the Cards group returns.
import type { BoardCaller } from '../../records/board-caller.js';
import type { Card, CardComment, CardRun, CardStatus } from '../../records/card.js';
import type { SessionHandoff, HandoffOutcome } from '../../session/handoff.js';
import type { KeysetPosition } from '../../util/keyset.js';
import type { MethodEffects } from './effects.js';

/** The ids a card waits on and the ids that wait on it. */
interface CardDeps {
  parents: string[];
  children: string[];
}

/** A card plus everything `hippo card show` prints about it. */
export interface CardDetail {
  card: Card;
  deps: CardDeps;
  runs: CardRun[];
  comments: CardComment[];
  handoff: SessionHandoff | null;
}

export interface CardListQuery {
  readonly status?: CardStatus;
  readonly limit: number;
  /** Resume after this (updatedAt, id) position; the list runs newest change first. */
  readonly after?: KeysetPosition;
}

/** A listed card with its comment activity, so a board can show it without one read per card; an
 * adapter may leave both out, and a reader then counts 0 messages and no last comment. */
export interface CardListItem extends Card {
  commentCount?: number;
  /** When the newest comment was written, or null with no comments. */
  lastCommentAt?: string | null;
}

export interface CardPage {
  readonly cards: CardListItem[];
  /** The position the next page starts after, or null when this page was the last. */
  readonly next: KeysetPosition | null;
}

export interface CardCreate {
  readonly title: string;
  readonly repo?: string;
  readonly contract?: string;
  readonly budget?: number;
  readonly dependsOn?: readonly string[];
}

export interface Cards {
  /** With a `caller`, the audit row of the card joins its write. */
  create(tenantId: string, input: CardCreate, caller?: BoardCaller): Promise<Card>;
  /** The card with its runs and comments, read together. */
  detail(tenantId: string, id: string): Promise<CardDetail | null>;
  /** One page of the tenant's cards, newest change first. */
  list(tenantId: string, query: CardListQuery): Promise<CardPage>;
  /** With a `caller`, the audit row of a claim that wins joins its write. */
  claim(
    tenantId: string,
    id: string,
    runtime: string,
    sessionId?: string,
    caller?: BoardCaller,
  ): Promise<(Card & { runId: number }) | null>;
  heartbeat(tenantId: string, id: string, runId: number): Promise<Card | null>;
  block(tenantId: string, id: string, reason: string, runId?: number): Promise<Card | null>;
  review(tenantId: string, id: string, runId?: number): Promise<Card | null>;
  complete(
    tenantId: string,
    id: string,
    outcome: HandoffOutcome,
    runId?: number,
  ): Promise<{ card: Card; promotedChildren: string[] } | null>;
  /** Ids reclaimed. */
  reclaimExpired(tenantId: string): Promise<string[]>;
  /** Rejects with NotFoundError for an unknown card; with `actor`, its audit row joins the transaction. */
  comment(
    tenantId: string,
    cardId: string,
    author: string,
    body: string,
    actor?: string,
  ): Promise<CardComment>;
}

/** What each Cards method does to the store; every adapter honours it. */
export const CARDS_EFFECTS = {
  create: 'write',
  detail: 'read',
  list: 'read',
  claim: 'write',
  heartbeat: 'write',
  block: 'write',
  review: 'write',
  complete: 'write',
  reclaimExpired: 'write',
  comment: 'write',
} as const satisfies MethodEffects<Cards>;
