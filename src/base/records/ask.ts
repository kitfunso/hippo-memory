// Agent asks: a question a waiting agent puts to Keith on the board, apart from the card lifecycle.
import { BadRequestError } from '../errors/api-errors.js';
import { cleanCommentText } from './card.js';

/** A tap between 1 or 2 labels, a reply in words, or a GPU yes-line that only Keith's own typing
 * answers. */
export type AskKind = 'choice' | 'text' | 'gpu';

export type AskStatus = 'open' | 'answered' | 'closed';

const ASK_KINDS: readonly AskKind[] = ['choice', 'text', 'gpu'];

/** Narrows a raw string, such as a CLI flag value, to an AskKind. */
export function isAskKind(v: string): v is AskKind {
  return ASK_KINDS.some((k) => k === v);
}

/** A question that a waiting agent put to Keith. */
export interface Ask {
  readonly id: number;
  readonly kind: AskKind;
  readonly question: string;
  readonly context: string | null;
  /** Choice only: 1 or 2 labels. */
  readonly options: readonly string[];
  /** Choice only: one of the options. */
  readonly pick: string | null;
  /** Gpu only: the line that Keith types. */
  readonly yesLine: string | null;
  readonly sessionName: string;
  /** An existing card, if the agent has one; an ask never creates, claims or blocks it. */
  readonly cardId: string | null;
  readonly status: AskStatus;
  /** The label that Keith tapped, or his words. */
  readonly answer: string | null;
  /** The tailnet login, or 'dashboard' for a ticket. */
  readonly answeredBy: string | null;
  readonly createdAt: string;
  readonly answeredAt: string | null;
  /** The waiter read the answer. */
  readonly pickedAt: string | null;
  /** The one Telegram line. */
  readonly remindedAt: string | null;
  /** The last check by the waiter. */
  readonly waiterAt: string | null;
}

/** What an agent sends to open an ask. */
export interface AskCreate {
  readonly kind: AskKind;
  readonly question: string;
  /** CLAUDE_CODE_SESSION_ID of the window that asks. */
  readonly sessionId: string;
  readonly sessionName: string;
  readonly context?: string;
  readonly options?: readonly string[];
  readonly pick?: string;
  readonly yesLine?: string;
  readonly cardId?: string;
}

/** Keith's answer: the label he tapped, or his words; never both. */
export type AskReply =
  | { readonly option: string; readonly text?: undefined }
  | { readonly text: string; readonly option?: undefined };

const QUESTION_MAX = 200;
const CONTEXT_MAX = 160;
const OPTION_MAX = 40;
const OPTIONS_MAX = 2;
const SESSION_NAME_MAX = 40;
const ID_MAX = 200;
const YES_LINE_MAX = 200;
const WORDS_MAX = 1000;
const REASON_MAX = 200;

/** An AskCreate with every text cleaned and in its limit, and the kind's own fields only. */
export interface CheckedAsk {
  readonly kind: AskKind;
  readonly question: string;
  readonly sessionId: string;
  readonly sessionName: string;
  readonly context: string | null;
  readonly options: readonly string[];
  readonly pick: string | null;
  readonly yesLine: string | null;
  readonly cardId: string | null;
}

/** `text` without control or bidi override characters, trimmed to 1..`max` UTF-16 units; any
 * other text is a 400 that names `field`. */
function clean(field: string, text: string, max: number): string {
  const out = cleanCommentText(text).trim();
  if (out.length === 0 || out.length > max) {
    throw new BadRequestError(`${field} must be 1 to ${max} characters`);
  }
  return out;
}

export const oneLine = (text: string): string => text.replace(/\s+/g, ' ');

function checkedOptions({ kind, options = [], pick }: AskCreate): string[] {
  if (kind !== 'choice') {
    if (options.length > 0 || pick !== undefined) {
      throw new BadRequestError(`a ${kind} ask takes no options and no pick`);
    }
    return [];
  }
  const labels = options.map((label) => clean('option', label, OPTION_MAX));
  if (labels.length < 1 || labels.length > OPTIONS_MAX || new Set(labels).size !== labels.length) {
    throw new BadRequestError(`a choice ask takes 1 or ${OPTIONS_MAX} different options`);
  }
  return labels;
}

/** The ask as the store keeps it; a text outside its limit, a field the kind does not take, or a
 * pick that is no option is a 400. */
export function checkedAsk(input: AskCreate): CheckedAsk {
  const { kind, cardId } = input;
  const options = checkedOptions(input);
  const pick = input.pick === undefined ? null : clean('pick', input.pick, OPTION_MAX);
  if (kind === 'choice' && (pick === null || !options.includes(pick))) {
    throw new BadRequestError('a choice ask needs a pick that is one of its options');
  }
  if ((kind === 'gpu') !== (input.yesLine !== undefined)) {
    throw new BadRequestError('only a gpu ask takes a yes-line, and it needs one');
  }
  return {
    kind,
    question: clean('question', oneLine(input.question), QUESTION_MAX),
    sessionId: clean('session id', input.sessionId, ID_MAX),
    sessionName: clean('session name', oneLine(input.sessionName), SESSION_NAME_MAX),
    context:
      input.context === undefined ? null : clean('context', oneLine(input.context), CONTEXT_MAX),
    options,
    pick,
    yesLine:
      input.yesLine === undefined ? null : clean('yes-line', oneLine(input.yesLine), YES_LINE_MAX),
    cardId: cardId === undefined ? null : clean('card id', cardId, ID_MAX),
  };
}

/** The reason an agent gives for a close, on one line and in its limit; empty or too long is a 400. */
export function checkedReason(reason: string): string {
  return clean('reason', oneLine(reason), REASON_MAX);
}

/** The reply with its text cleaned and in its limit; a reply of both forms or neither is a 400. */
export function checkedReply(reply: AskReply): AskReply {
  if (reply.option !== undefined && reply.text === undefined) {
    return { option: clean('option', reply.option, OPTION_MAX) };
  }
  if (reply.text !== undefined && reply.option === undefined) {
    return { text: clean('text', reply.text, WORDS_MAX) };
  }
  throw new BadRequestError('give exactly one of option or text');
}
