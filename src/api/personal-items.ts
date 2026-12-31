// The rule that an item saved from a session stays personal when it says what a personal note of that session says.
import { contentTokens, scoreOverlap } from '../base/rank/prompt-recall.js';
import { shownText } from '../base/memory/lead-in.js';
import { personalScopeOf } from '../base/scope/recall-scope.js';
import { errorFields, errorMessage, log } from '../base/util/log.js';
import { sessionScope, type CaptureProject, type CaptureScope } from './private-reads.js';

/** The share recall's near-duplicate check asks for, here of the shorter text: an item is often one
 * sentence of a long note, or holds a short note whole. */
const TOLD_MIN_SHARE = 0.4;
/** One common word is chance, unless the shorter text has only one. */
const TOLD_MIN_SHARED = 2;
/** An item that also holds other news repeats one sentence of a note, not 40% of it. */
const SENTENCE_MIN_SHARE = 0.5;
const SENTENCE_END = /[.;!?]\s+|\n+/;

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

/** Where each item of a session is saved. */
export interface ItemScopes extends CaptureScope {
  /** The items that go to the person's own scope in place of `scope`; absent when there are none. */
  readonly personal?: { readonly scope: string; readonly items: readonly string[] };
}

type SessionsContext = Parameters<typeof sessionScope>[0];

/** `captureScope` for a save of `items`, each of them the text that will be stored. */
export async function itemScopes(
  ctx: SessionsContext,
  { sessionId, project }: { readonly sessionId: string; readonly project: CaptureProject },
  items: readonly string[],
): Promise<ItemScopes> {
  const { save, scope, ownNotes } = await sessionScope(ctx, sessionId, project);
  const own = personalScopeOf(ctx.actor);
  if (!save || own === null || ownNotes.length === 0) return { save, scope };
  const told = await toldItems(ctx, ownNotes, items);
  return told.length === 0
    ? { save, scope }
    : { save, scope, personal: { scope: own, items: told } };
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
    const texts = notes.map(shownText);
    const words = texts.map(comparedWords);
    const sentences = texts.flatMap((text) => text.split(SENTENCE_END)).map(comparedWords);
    return items.filter((item) => {
      const said = comparedWords(item);
      return (
        words.some((note) => tellsNote(said, note)) ||
        sentences.some((part) => part.size > 2 && tellsNote(said, part, SENTENCE_MIN_SHARE))
      );
    });
  } catch (err) {
    log.warn(
      `personal notes not read, so each item stays personal: ${errorMessage(err)}`,
      errorFields(err),
    );
    return items;
  }
}
