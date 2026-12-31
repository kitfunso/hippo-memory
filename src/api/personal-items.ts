// The rule that an item saved from a session stays personal when it says what a personal note of that session says, or
// what the person asked to keep private.
import { contentTokens, scoreOverlap } from '../base/rank/prompt-recall.js';
import { shownText } from '../base/memory/lead-in.js';
import { personalScopeOf } from '../base/scope/recall-scope.js';
import { errorFields, errorMessage, log } from '../base/util/log.js';
import { DAY_MS } from '../base/util/time.js';
import { sessionScope, type CaptureProject, type CaptureScope } from './private-reads.js';
import { ownerOrSubject, sharedStoreOf, type Context } from './types.js';

/** The share recall's near-duplicate check asks for, here of the shorter text: an item is often one
 * sentence of a long note, or holds a short note whole. */
const TOLD_MIN_SHARE = 0.4;
/** One common word is chance, unless the shorter text has only one. */
const TOLD_MIN_SHARED = 2;
/** An item that also holds other news repeats one sentence of a note, not 40% of it. */
const SENTENCE_MIN_SHARE = 0.5;
const SENTENCE_END = /[.;!?]\s+|\n+/;
/** A shorter sentence of a note is chance; one of a private message can be the whole rule. */
const NOTE_SENTENCE_WORDS = 3;

/** Whether two texts, as their content words, say the same thing. A text with no such word cannot be
 * compared, so it counts as told. */
export function tellsNote(
  item: ReadonlySet<string>,
  note: ReadonlySet<string>,
  minShare = TOLD_MIN_SHARE,
): boolean {
  const shorter = Math.min(item.size, note.size);
  const { shared } = scoreOverlap(item, note, 'jaccard');
  return shared >= Math.min(TOLD_MIN_SHARED, shorter) && shared >= minShare * shorter;
}

/** `contentTokens` with a plural "s" dropped, so "interviews" meets "interview". */
function comparedWords(text: string): Set<string> {
  return new Set([...contentTokens(text)].map((w) => (w.length > 4 ? w.replace(/s$/, '') : w)));
}

/** A text as the words that are compared, whole and by sentence. */
interface Compared {
  readonly whole: ReadonlySet<string>;
  readonly sentences: readonly ReadonlySet<string>[];
}

function compared(text: string, sentenceWords = NOTE_SENTENCE_WORDS): Compared {
  const sentences = text.split(SENTENCE_END).map(comparedWords);
  return {
    whole: comparedWords(text),
    sentences: sentences.filter((part) => part.size >= sentenceWords),
  };
}

function tellsAny(item: string, texts: readonly Compared[]): boolean {
  const said = comparedWords(item);
  return texts.some(
    ({ whole, sentences }) =>
      tellsNote(said, whole) || sentences.some((part) => tellsNote(said, part, SENTENCE_MIN_SHARE)),
  );
}

const THIS = '(?:this|that|it|these|those|them)';
const NAMED = '(?:rule|note|one|part|info|information|preference|message|fact|detail|point)s?';
const KIND = `(?: ${NAMED})?`;
const TEAM =
  '(?:the |my |our )?(?:whole |entire |other |rest of the )?(?:team|others|colleagues|teammates|company)';
const OTHERS = `(?:${TEAM}|other people|anyone|anybody|everyone|everybody)`;
/** "keep this private" says it, "keep this private field" does not. */
const END = String.raw`(?=\s*(?:[.,;:!?)\n]|$|(?:for|and|so|but|because|please|that|about)\b))`;
const NEVER = "(?:do not|don't|dont|never)";
/** "do not keep this private" and "not just for me" say the opposite. */
const NOT = String.raw`(?<!(?:(?:\bnot|\bnever|n't)(?: (?:need|have) to)?|\bno need to) )`;
const ONLY = '(?:just|only|strictly)';
const PRIVATE = '(?:private|personal|secret|confidential|between us)';
/** English only. A false hit keeps an item personal, and never opens one. */
const ASKS_PRIVATE = new RegExp(
  [
    String.raw`${NOT}\b${ONLY} (?:for (?:me|myself)|between us)\b`,
    String.raw`${NOT}\bfor (?:me|myself) (?:only|alone)\b`,
    String.raw`${NOT}\bkeep ${THIS}${KIND}(?: ${ONLY})? (?:${PRIVATE}|to yourself)\b${END}`,
    String.raw`\b(?:save|store|remember|mark) ${THIS}${KIND} as (?:a )?(?:private|personal)\b`,
    String.raw`\b${NEVER} (?:share|show|save|send) (?:${THIS}${KIND} )?(?:with|to|for) ${OTHERS}\b${END}`,
    String.raw`\b${NEVER} (?:tell|show) ${OTHERS}\b${END}`,
    String.raw`\b${NEVER} share ${THIS}${KIND}${END}`,
    String.raw`\b(?:(?:this|that)${KIND} (?:is|stays)|that's|it's) (?:${ONLY} )?${PRIVATE}\b${END}`,
    String.raw`\b(?:private|personal) ${NAMED}:`,
    String.raw`\bnot for ${TEAM}\b${END}`,
    String.raw`\b(?:for (?:my|your) eyes only|off the record|between you and me)\b`,
  ].join('|'),
  'gi',
);
/** A request with fewer words beside it is also about the message before it. */
const MIN_OWN_WORDS = 3;

/** What a person typed, without the words that ask to keep it private. */
interface Typed {
  readonly asks: boolean;
  readonly text: Compared;
}

function typed(message: string): Typed {
  const plain = message.replaceAll('\u2019', "'");
  const rest = plain.replace(ASKS_PRIVATE, ' ');
  return { asks: rest !== plain, text: compared(rest, 1) };
}

/** The private texts of `last`, with the one before it when `last` says little more than the request. */
function privateOf<T extends Typed>(before: T | undefined, last: T): T[] {
  if (!last.asks) return [];
  const both = before && last.text.whole.size < MIN_OWN_WORDS ? [before, last] : [last];
  // A text with no words left would count as told by every item.
  return both.filter(({ text }) => text.whole.size > 0);
}

/** One message of a person, as words and never as text. */
export interface Said extends Typed {
  readonly at: number;
  readonly window: string | undefined;
  /** Private; any other message is held until the next one of its window. */
  readonly kept?: true;
}

const SAID_KEPT = 40;
const SAID_LIFE_MS = 7 * DAY_MS;

type SaidContext = Pick<
  Context,
  'callers' | 'window' | 'tenantId' | 'actor' | 'config' | 'reach' | 'infra'
>;

const personKey = ({ tenantId, actor }: SaidContext): string =>
  JSON.stringify([tenantId, ownerOrSubject(actor)]);

/** Keeps a private message in mind for the saves that never see it: the agent's own, and those of a
 * compaction or a failure. The end of the chat also reads its texts, so a restart loses little. */
export function noteSaid(ctx: SaidContext, message: string): void {
  const people = ctx.callers?.saidPrivate;
  if (!people) return;
  const { window } = ctx;
  const held = people.get(personKey(ctx)) ?? [];
  const said: Said = { ...typed(message), at: ctx.infra.clock().getTime(), window };
  const before = held.filter((one) => one.window === window).at(-1);
  const asked = privateOf(before, said);
  const rest = held.filter((one) => !asked.includes(one) && (one.kept || one.window !== window));
  const added = asked.length > 0 ? asked.map((one) => ({ ...one, kept: true as const })) : [said];
  people.set(personKey(ctx), [...rest, ...added].slice(-SAID_KEPT));
}

function keptPrivate(ctx: SaidContext): Compared[] {
  const held = ctx.callers?.saidPrivate?.get(personKey(ctx)) ?? [];
  const since = ctx.infra.clock().getTime() - SAID_LIFE_MS;
  const here = ({ window }: Said): boolean => !window || !ctx.window || window === ctx.window;
  return held.filter((one) => one.kept && one.at >= since && here(one)).map(({ text }) => text);
}

/** Whether `text` tells what the person asked to keep private in this window. */
export function tellsPrivate(ctx: SaidContext, text: string): boolean {
  const kept = sharedStoreOf(ctx) ? keptPrivate(ctx) : [];
  return kept.length > 0 && tellsAny(text, kept);
}

/** Where each item of a session is saved. */
export interface ItemScopes extends CaptureScope {
  /** The items that go to the person's own scope in place of `scope`; absent when there are none. */
  readonly personal?: { readonly scope: string; readonly items: readonly string[] };
  /** The private items of a key with no person of its own: no scope is theirs, so none is saved. */
  readonly unsaved?: readonly string[];
}

type SessionsContext = Parameters<typeof sessionScope>[0];

interface ItemsOf {
  readonly sessionId: string;
  readonly project: CaptureProject;
  /** The session's own texts, where the caller has them: the person's in order, then the replies. */
  readonly texts?: readonly string[];
}

/** `captureScope` for a save of `items`, each of them the text that will be stored. */
export async function itemScopes(
  ctx: SessionsContext & SaidContext,
  { sessionId, project, texts = [] }: ItemsOf,
  items: readonly string[],
): Promise<ItemScopes> {
  const { save, scope, ownNotes } = await sessionScope(ctx, sessionId, project);
  if (!save || !sharedStoreOf(ctx)) return { save, scope };
  const own = personalScopeOf(ctx.actor);
  const session = texts.map(typed);
  const secret = [
    ...keptPrivate(ctx),
    ...session.flatMap((text, i) => privateOf(session[i - 1], text)).map(({ text }) => text),
  ];
  const told = new Set(items.filter((item) => tellsAny(item, secret)));
  if (own === null) return told.size === 0 ? { save, scope } : { save, scope, unsaved: [...told] };
  if (ownNotes.length > 0) for (const item of await toldItems(ctx, ownNotes, items)) told.add(item);
  return told.size === 0
    ? { save, scope }
    : { save, scope, personal: { scope: own, items: [...told] } };
}

async function toldItems(
  ctx: SessionsContext,
  noteIds: readonly string[],
  items: readonly string[],
): Promise<readonly string[]> {
  const ids = noteIds.filter((id) => id !== '');
  try {
    const notes = await ctx.store.entriesByIds(ids, ctx.tenantId);
    // With a note gone, no item can be shown to be free of it.
    if (notes.length < noteIds.length) return items;
    const texts = notes.map((note) => compared(shownText(note)));
    return items.filter((item) => tellsAny(item, texts));
  } catch (err) {
    log.warn(
      `personal notes not read, so each item stays personal: ${errorMessage(err)}`,
      errorFields(err),
    );
    return items;
  }
}
