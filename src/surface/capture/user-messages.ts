// The messages a person typed in a session, as capture items: each one whole, so a fact told in
// chat can be recalled later even when it states no rule.
import { createHash } from 'node:crypto';
import { USER_MESSAGE_TAG } from '../../base/memory/entry.js';
import { ID_SUFFIX_CHARS } from '../../base/util/token-text.js';
import { truncateCodePointSafe } from '../../base/util/code-point-cut.js';
import { proseOnly, withoutBold, type ExtractedItem } from './extract.js';
import type { SessionTurn } from './transcript.js';

const MAX_USER_MESSAGE_CHARS = 2000;
/** A reply such as "ok thanks" holds nothing to recall. */
const MIN_USER_MESSAGE_WORDS = 3;

const CUT_MARK = '…';

/** A person's words as a message is stored, before the cut: scrubbed after the bold markers go, as
 * capture's own items are. */
function cleaned(text: string, scrub: (text: string) => string): string {
  return scrub(withoutBold(text)).trim();
}

/** One item per user turn with enough prose, scrubbed and cut, in the order typed. */
export function userMessageItems(
  turns: readonly SessionTurn[],
  scrub: (text: string) => string,
  sessionId?: string,
): ExtractedItem[] {
  return turns
    .filter((turn) => turn.role === 'user')
    .map(({ lineId, at, text }) => ({ lineId, at, text: cleaned(text, scrub) }))
    .filter(({ text }) => isWorthKeeping(text))
    .map(({ lineId, at, text }) => {
      const content = cut(text);
      const artifactRef = refOf(sessionId, lineId, text);
      const tags = [USER_MESSAGE_TAG];
      return { content, category: USER_MESSAGE_TAG, tags, artifactRef, saidAt: at };
    });
}

// Chinese, Japanese and Thai put no space between words, so a dictionary counts them.
const UNSPACED = /[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Thai}]/u;
// Made on first use: every CLI verb imports this file, and the locale tables are slow to load.
let wordSplitter: Intl.Segmenter | undefined;

function isWorthKeeping(text: string): boolean {
  const prose = proseOnly(text);
  const words = UNSPACED.test(prose)
    ? [
        ...(wordSplitter ??= new Intl.Segmenter('en', { granularity: 'word' })).segment(prose),
      ].filter(({ isWordLike }) => isWordLike)
    : prose.split(/\s+/).filter(Boolean);
  return words.length >= MIN_USER_MESSAGE_WORDS;
}

/** A long message is mostly a paste, so it keeps only the person's own words, then is cut. */
function cut(text: string): string {
  if (text.length <= MAX_USER_MESSAGE_CHARS) return text;
  const prose = proseOnly(text)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (prose.length <= MAX_USER_MESSAGE_CHARS) return prose;
  const room = MAX_USER_MESSAGE_CHARS - CUT_MARK.length;
  return truncateCodePointSafe(prose, room).trimEnd() + CUT_MARK;
}

/** `session:<session id>/<line id>`, or a hash of the whole message where the line has no id. */
export function messageRef(
  sessionId: string | undefined,
  turn: SessionTurn,
  scrub: (text: string) => string,
): string {
  return refOf(sessionId, turn.lineId, cleaned(turn.text, scrub));
}

function refOf(sessionId: string | undefined, lineId: string | undefined, whole: string): string {
  const line = lineId ?? createHash('sha256').update(whole).digest('hex').slice(0, ID_SUFFIX_CHARS);
  return `session:${sessionId ?? 'unknown'}/${line}`;
}
