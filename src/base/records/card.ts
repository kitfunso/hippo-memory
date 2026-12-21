// Work-queue card types: a claimable unit of work, N candidates claim one row, first wins.
import { MAX_ID_LEN } from '../util/limits.js';
import { HOUR_MS } from '../util/time.js';
/** A work-queue card's lifecycle state; CARD_TRANSITIONS lists the legal moves between them. */
export type CardStatus =
  | 'backlog'
  | 'ready'
  | 'running'
  | 'blocked'
  | 'review'
  | 'done'
  | 'shelved';

const CARD_STATUSES: readonly CardStatus[] = [
  'backlog',
  'ready',
  'running',
  'blocked',
  'review',
  'done',
  'shelved',
];

/** Narrows a raw string, such as a CLI flag value, to a CardStatus. */
export function isCardStatus(v: string): v is CardStatus {
  return CARD_STATUSES.some((s) => s === v);
}

/** A card row; leaseUntil and heartbeatAt are null unless the card is running, and a card
 * claimed under 1.40.0 runs with both null until a heartbeat sets them. */
export interface Card {
  id: string;
  title: string;
  status: CardStatus;
  assigneeRuntime: string | null;
  repo: string | null;
  contract: string | null;
  budget: number | null;
  leaseUntil: string | null;
  heartbeatAt: string | null;
  createdAt: string;
  updatedAt: string;
  tenantId: string;
  scope: string | null;
}

/** One claim-to-close attempt at a card by a runtime. */
export interface CardRun {
  id: number;
  card: string;
  runtime: string;
  sessionId: string | null;
  started: string;
  ended: string | null;
  outcome: string | null;
}

/** A comment left on a card. */
export interface CardComment {
  id: number;
  cardId: string;
  author: string;
  body: string;
  createdAt: string;
}

// Controls but \n and \t, and every format character: bidi overrides, zero-width marks and the tag
// block, which a model reads but a screen does not show.
const UNSAFE_COMMENT_CHARS = /(?![\n\t])\p{Cc}|\p{Cf}/gu;

/** A comment's text without the characters that could disguise it on screen. */
export function cleanCommentText(text: string): string {
  return text.replace(UNSAFE_COMMENT_CHARS, '');
}

/** The most UTF-16 units one card comment holds, the unit `String.length` counts. */
export const COMMENT_MAX = 1000;

/** Why a text was refused, in the words each surface that answers a refusal uses. */
export const COMMENT_RULE = `body must be 1 to ${COMMENT_MAX} UTF-16 units once control characters are removed`;

// What the dashboard signs with; a signed-in dashboard user is a login, which holds an @.
const RESERVED_AUTHORS: ReadonlySet<string> = new Set(['dashboard', 'keith', 'system']);

/** The name an agent signs a comment with: one clean line, or '' when nothing is left or the name
 * is one only the dashboard may sign with. */
export function agentAuthor(raw: string | undefined): string {
  const name = cleanCommentText(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ID_LEN);
  return RESERVED_AUTHORS.has(name.normalize('NFKC').toLowerCase()) || name.includes('@')
    ? ''
    : name;
}

/** A comment's text as every surface stores it: cleaned and trimmed, or null when nothing is left
 * or it passes COMMENT_MAX. */
export function commentTextOrNull(raw: string): string | null {
  const text = cleanCommentText(raw).trim();
  return text.length === 0 || text.length > COMMENT_MAX ? null : text;
}

/** The last line of a card read, which a hook trusts alone: the card, the oldest and newest comment id
 * shown, and `complete=no` when older comments were left out. `shownIds` run oldest first. */
export function readMarker(cardId: string, shownIds: readonly number[], total: number): string {
  const complete = shownIds.length === total ? 'yes' : 'no';
  const [from = 0] = shownIds;
  const upto = shownIds[shownIds.length - 1] ?? 0;
  return `[hippo-read card=${cardId} from=${from} upto=${upto} complete=${complete}]`;
}

/** The last line of a comment that was posted, which a hook trusts alone. */
export function postedMarker(cardId: string, commentId: number): string {
  return `[hippo-posted card=${cardId} comment=${commentId}]`;
}

/** A listed card with the comment activity an adapter may leave out filled in: no count is 0, no time is null. */
export function withCommentActivity<
  C extends Card & { commentCount?: number; lastCommentAt?: string | null },
>(card: C) {
  return {
    ...card,
    commentCount: card.commentCount ?? 0,
    lastCommentAt: card.lastCommentAt ?? null,
  };
}

/** The legal next-statuses for each CardStatus. */
export type CardTransitions = { readonly [S in CardStatus]: readonly CardStatus[] };

/** transitionCard checks every status write against this map. */
export const CARD_TRANSITIONS: CardTransitions = {
  backlog: ['ready'],
  ready: ['running'],
  running: ['blocked', 'review', 'ready'],
  blocked: ['running'],
  review: ['done', 'shelved'],
  done: [],
  shelved: [],
};

/** One fixed lease: a heartbeat renews it, and a runtime silent this long is what reclaimExpiredCards
 * returns to ready. */
export const CARD_LEASE_MS = 4 * HOUR_MS;

/** Throws on any move CARD_TRANSITIONS does not allow, before a status write touches the row. */
export function assertCardTransition(from: readonly CardStatus[], to: CardStatus): void {
  for (const status of from) {
    if (!CARD_TRANSITIONS[status].includes(to)) {
      throw new Error(`illegal card transition: ${status} -> ${to}`);
    }
  }
}
