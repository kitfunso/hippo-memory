// The sentence before and the sentence after a captured line: which of them may stand beside it, and
// what is taken out of them first.
import type { HippoConfig } from '../../base/config/config.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { besideText, withoutNeighbours } from '../../base/util/beside-line.js';
import type { Captures, NeighbourCheckOptions } from '../../base/ports/store/capture.js';
import { LEAD_LABEL } from '../../base/session/lead-label.js';
import { detectInstructionIn } from '../../domain/trust/instruction-detect.js';
import {
  continues,
  countUpTo,
  isLogLine,
  placedSentences,
  type Beside,
  type PlacedSentence,
} from './extract.js';

/** A longer sentence is left out whole, since a cut one can say the opposite. */
const MAX_NEIGHBOUR_CHARS = 400;

// "Alder: ...", "[10:42] Alder (ops): ...", "alder - ...", "alder> ...", "<alder> ..." or "[Alder] ...", as
// a pasted chat names who speaks.
// Each part ends in one way only, so a row of numbers is read once.
const CLOCK = String.raw`\[[^\]\n]{1,40}\]\s*|\d[\d:.,/-]*(?: ?[ap]m)?\s+(?:-\s+)?`;
const WORD = String.raw`[\p{L}\p{N}@._'\u2019-]+`;
/** A name stands near the start of its line. */
const MAX_LABEL = 160;
const ROLE = String.raw`(?: ?[([][^)\]\n]{0,40}[)\]])?`;
const NAME_END =
  '(?:(?:,? \\d[\\d:.]{0,12})?(?:[*_]{0,3} ?(?::(?=[*_\\s]|$)|\uff1a)| [-\u2013\u2014] |> )' +
  '| {1,4}\\d{1,2}:\\d\\d ?[AaPp][Mm]\\b)';
const NAME = String.raw`[*_]{0,3}(${WORD}(?: ${WORD}){0,5})${ROLE}${NAME_END}`;
const SPEAKER = new RegExp(
  `^(?:\\[\\p{L}[^\\]\n]{0,40}\\]\\s|(?:${CLOCK})*(?:<[^>\n]{1,40}>|${NAME}))`,
  'u',
);
// Labels that name what a sentence is, not who says it.
const LABELS = (
  'reason why because note notes fix cause context background example exception except result ' +
  'summary important todo tip unless also so but then instead otherwise'
).split(' ');
const NOT_A_SPEAKER = new RegExp(`(?:^|\\s)(?:${LABELS.join('|')})$`, 'i');

/** Whether a new speaker starts with this sentence, as far as its label tells. */
function namesSpeaker(sentence: string): boolean {
  const label = SPEAKER.exec(sentence.slice(0, MAX_LABEL));
  if (!label || LEAD_LABEL.test(sentence)) return false;
  const name = label[1];
  if (name === undefined) return true;
  // "Never do these:" leads a list in; a name of more words has a capital at both ends.
  const words = name.split(' ');
  const isName = words.length === 1 || ![words[0], words.at(-1)!].some((w) => /^\p{Ll}/u.test(w));
  return isName && !NOT_A_SPEAKER.test(name);
}

// Also "b)", "(2)" and a sign such as a cross.
const NUMBER = String.raw`\(?(?:\d{1,3}|\p{L})[.)]|\p{Extended_Pictographic}\ufe0f?`;
const ITEM = String.raw`\s*(?:[-*+\u00b7\u2022\u2013\u2014\u2192\u25aa\u25cf\u25e6\u2713-\u2718]|${NUMBER})\s`;
const LIST_ITEM = new RegExp(`^${ITEM}`, 'u');
/** A full sentence; a title has no sign at its end, and a sign in quotes can stand in a sentence. */
const FULL = /[.!?\u3002\uff01\uff1f][*_]*$/;
/** A short form or dots in a sentence, which the splitter takes for its end: "Mr.", "J. R.", "U.S.", "...". */
const SHORT_FORM = new RegExp(
  String.raw`[^.!?:\uff1a\s][^\p{L}\p{N}.!?:\uff1a]*\s[^\p{L}\p{N}.!?:\uff1a]*(?:(?:\p{Lu}\p{Ll}{1,3}|\p{L}` +
    String.raw`|approx|incl|dept|messrs|resp|ca|no)\.[^\p{L}\p{N}]*)+$|\.\.[^\p{L}\p{N}]*$`,
  'u',
);
const MAX_SHORT_FORM = 40;
/** Whether a text surely ends a sentence. */
const isEnd = (text: string): boolean =>
  FULL.test(text) && !SHORT_FORM.test(text.slice(-MAX_SHORT_FORM));
const COLON_END = /[:\uff1a][\s*_]*$/;
const HEADING = /^\s*#/;
/** A line that starts in bold is most often a title. */
const BOLD_START = /^\s*\*\*/;

// A few words with no sign after them are a name or a time over a chat turn, not a sentence.
const SENTENCE = /[.!?\u2026\u3002\uff01\uff1f:;]["'\u201d\u2019)\]*_]*$|(?:\S+\s+){3}\S/;

function usable(sentence: string): string {
  const fits = sentence.length <= MAX_NEIGHBOUR_CHARS && SENTENCE.test(sentence);
  return fits && !isLogLine(sentence, false) && !namesSpeaker(sentence) ? sentence : '';
}

/** A paragraph, or one list item without the lists in it. */
interface Part {
  readonly isItem: boolean;
  /** How far its first line is set in. */
  readonly margin: number;
  /** The paragraph right over this one, when both are plain. */
  readonly above?: Part;
  /** Whether it leads a list, a code block or a table: then it says something about that one. */
  isOver: boolean;
}

interface Line {
  readonly start: number;
  readonly part?: Part;
  /** Whether the line over it did not end its sentence, so a "never" can stand there. */
  readonly isRest: boolean;
}

/** Finds the line that holds a place of the prose, and the part that the line belongs to. */
function lineFinder(prose: string, cuts: readonly number[]): (at: number) => Line {
  const lines: Line[] = [];
  const cutAt = new Set(cuts);
  let start = 0;
  let part: Part | undefined;
  let last: Part | undefined;
  let previous = '';
  for (const line of prose.split('\n')) {
    const isItem = LIST_ITEM.test(line);
    const isApart = isItem || cutAt.has(start) || HEADING.test(line) || HEADING.test(previous);
    const indent = line.length - line.trimStart().length;
    const leads = isItem && !(last?.isItem && indent <= last.margin);
    if (last && (cutAt.has(start) || leads)) last.isOver = true;
    const isSetIn = indent === 0 ? continues(line, previous) : indent > (part?.margin ?? 0);
    const goesOn = part && !isApart && (!part.isItem || isSetIn);
    if (line.trim() === '') part = undefined;
    else if (!goesOn) {
      const gap = lines.at(-1);
      const isBelow = previous.trim() === '' && !cutAt.has(gap?.start ?? 0);
      const isPlain = !isItem && !last?.isItem && last?.margin === indent;
      const above = isBelow && isPlain && lines.at(-2)?.part === last ? last : undefined;
      part = last = { isItem, margin: indent, above, isOver: false };
    }
    if (part) part.isOver = COLON_END.test(line);
    const isEnded = isEnd(previous.trimEnd()) || COLON_END.test(previous);
    lines.push({ start, part, isRest: !isApart && previous.trim() !== '' && !isEnded });
    previous = line;
    start += line.length + 1;
  }
  const starts = lines.map((line) => line.start);
  return (at) => lines[countUpTo(starts, at) - 1];
}

/** Finds, for a range of one turn's text, the sentences beside it that the same speaker said: the one
 * before also from the paragraph over it, the one after from its own paragraph. */
function neighboursIn(text: string): (from: number, to: number) => Beside | undefined {
  const { prose, sentences, cuts } = placedSentences(text);
  const ends = sentences.map((s) => s.to);
  const lineOf = lineFinder(prose, cuts);
  const opensLine = ({ from }: PlacedSentence): boolean =>
    !/[\p{L}\p{N}]/u.test(prose.slice(lineOf(from).start, from));
  const isTitle = (said: PlacedSentence): boolean =>
    !isEnd(prose.slice(said.from, said.to)) ||
    (opensLine(said) && BOLD_START.test(prose.slice(lineOf(said.from).start)));
  const isHalf = (said: PlacedSentence): boolean =>
    opensLine(said)
      ? lineOf(said.from).isRest
      : !isEnd(prose.slice(Math.max(0, said.from - MAX_SHORT_FORM), said.from).trimEnd());
  return (from, to) => {
    const first = countUpTo(ends, from);
    const own = sentences[first];
    let last = first;
    while (sentences[last + 1]?.from < to) last++;
    const prev = sentences[first - 1];
    const next = sentences[last + 1];
    const { part } = lineOf(from);
    const isIn = (said?: PlacedSentence, ...places: ReadonlyArray<Part | undefined>): boolean =>
      said !== undefined && places.some((place) => place && lineOf(said.from).part === place);
    // What stands over a line can lead to it; what stands under its paragraph leads to something else.
    const isBeside = isIn(prev, part, part?.above) && own && !namesSpeaker(own.text);
    const before = isBeside && !isHalf(prev) ? usable(prev.text) : '';
    const after = isIn(next, part) && !part?.isOver && !isTitle(next) ? usable(next.text) : '';
    return before || after ? { before, after } : undefined;
  };
}

/** The finder that `extractFromTexts` takes, none with the switch off. */
export const neighbourFinder = ({
  keySentences,
}: Partial<HippoConfig>): typeof neighboursIn | undefined =>
  keySentences?.enabled ? neighboursIn : undefined;

/** The neighbours as the row stores them; none when they make a clean line look like an order to
 * the agent. */
export function neighbourText(content: string, beside: Beside | undefined): string | undefined {
  if (!beside) return undefined;
  const leadIn = besideText(beside.before, beside.after);
  const isOrder = detectInstructionIn({ content, leadIn }).flagged;
  return isOrder && !detectInstructionIn({ content }).flagged ? undefined : leadIn;
}

/** The entries without the neighbours that hold a deleted or rejected text. */
export async function withAllowedNeighbours(
  captures: Captures,
  entries: readonly MemoryEntry[],
  opts: NeighbourCheckOptions,
): Promise<readonly MemoryEntry[]> {
  if (!entries.some(({ leadIn }) => leadIn)) return entries;
  // A store that cannot say which texts were deleted gets no neighbours.
  return captures.allowedNeighbours?.(entries, opts) ?? entries.map(withoutNeighbours);
}
