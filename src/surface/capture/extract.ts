import { CORRECTIONS, statedText } from '../../base/session/lead-label.js';
import { duplicateKey } from '../../base/util/same-text.js';
import {
  assessAutomaticMemory,
  asideCloseOffset,
  QUOTE_MARK,
} from '../../base/memory/memory-quality.js';
import { CAPTURED_NOTE_TAG, ERROR_TAG } from '../../base/memory/entry.js';
import { blankCodeSpans, strongMarkers } from '../../base/memory/markdown-delimiters.js';

/** The sentences beside an item in the turn that said it, '' for none. */
export interface Beside {
  readonly before: string;
  readonly after: string;
}

export interface ExtractedItem {
  content: string;
  beside?: Beside;
  category: string;
  tags: string[];
  /** A person said it, not the agent: capture pins a rule that carries this. */
  fromUser?: boolean;
  /** How many of the person's turns came after the one that said it; 0 is the last. */
  turnsFromEnd?: number;
  /** When that turn was typed, where the transcript says. */
  saidAt?: string;
  /** Points to the message that said it. */
  artifactRef?: string;
}

/** A rule the person stated: capture pins it and tags it as theirs. */
export function isStatedRule(item: ExtractedItem): boolean {
  return item.fromUser === true && item.category === 'rule';
}

/** Each item dated by the last turn that said any copy of its text, here or in `others`, so a rule
 *  capture reads again after its reversal stays live whichever copy dedup keeps. */
export function latestCopies<T extends ExtractedItem>(
  items: readonly T[],
  others: readonly ExtractedItem[] = [],
  keyOf: (text: string) => string = duplicateKey,
): T[] {
  const latest = new Map<string, number>();
  for (const item of [...items, ...others]) {
    const at = item.turnsFromEnd;
    if (at === undefined) continue;
    const key = keyOf(item.content);
    latest.set(key, Math.min(at, latest.get(key) ?? at));
  }
  return items.map((item) => {
    const at = latest.get(keyOf(item.content));
    return at === undefined || at === item.turnsFromEnd ? item : { ...item, turnsFromEnd: at };
  });
}

/** Each text once, where its first copy stood; a later copy that is the person's rule replaces a
 *  first copy that is not, so a preference restated in a reply keeps its rule status. */
export function oncePerText(
  items: readonly ExtractedItem[],
  admit: (item: ExtractedItem) => boolean = () => true,
): ExtractedItem[] {
  const kept: ExtractedItem[] = [];
  const slot = new Map<string, number>();
  for (const item of items) {
    const key = duplicateKey(item.content);
    const at = slot.get(key);
    if (at === undefined) {
      if (admit(item)) slot.set(key, kept.push(item) - 1);
    } else if (isStatedRule(item) && !isStatedRule(kept[at]) && admit(item)) {
      kept[at] = item;
    }
  }
  return kept;
}

/** The items with `scrub` applied to each text, as a path stores them; scrubbing can make two
 * items one, and the first stays unless a later one is the person's rule. */
export function scrubbedItems(
  items: readonly ExtractedItem[],
  scrub: (text: string) => string,
): ExtractedItem[] {
  const clean = items.map(({ beside, ...item }) => {
    const text = { ...item, content: scrub(item.content) };
    if (!beside) return text;
    return { ...text, beside: { before: scrub(beside.before), after: scrub(beside.after) } };
  });
  return oncePerText(clean);
}

const DECISION_PATTERNS = [
  /\b(?:we(?:'ve| have)?|i(?:'ve| have)?|let's)\s+decid(?:ed|e)\b/i,
  /\b(?:let's|we(?:'ll| will| should)?)\s+(?:go with|do|use|try|build|implement|switch to)\b/i,
  /\b(?:going|went)\s+with\b/i,
  /\b(?:the plan is|plan:|decision:)\s/i,
];
const RULE_LABEL = /\b(?:the rule is|rule:|important:|critical:|remember:)\s/i;
const RULE_PATTERNS = [
  /\b(?:never|always|must(?:\s+not)?|do(?:n't| not)\s+ever)\s/i,
  RULE_LABEL,
  /\b(?:make sure|ensure)\s/i,
];
// The lead words sit in a lookbehind so the match starts on the keyword, where the bracket check reads.
const HELPER_VERB = String.raw`(?:has|have|had|was|were|been|is|are|did|does|got)\b`;
// An order uses the bare verb: "but always fails" and "never closes it" report ("focus" and "pass" are bare).
const REPORTING_VERB = String.raw`(?!\w*(?:ss|us|is|as)\b)\w{2,}s\b`;
// "Never mind", "never again." and "never seen that before" are remarks; "never again use npm" is an order.
const REMARK = String.raw`(?:(?:mind|seen|heard|thought|there)\b|again\s*(?:[.,;:!?()-]|$))`;
const STANDING = String.raw`(?:never|always|do(?:n't| not)\s+ever)\s+`;
const NEVER_WORD = String.raw`${STANDING}(?!${HELPER_VERB}|${REPORTING_VERB}|${REMARK})`;
// "Always tabs" orders a thing by its name; "never tests the empty list" has an object, so it reports.
const NEVER_THING =
  String.raw`${STANDING}(?:tabs|spaces|tests|docs|secrets|comments|types|semicolons|quotes|emojis|enums|classes|` +
  String.raw`interfaces|globals|constants|fixtures|credentials|passwords|tokens|migrations|braces)\b` +
  String.raw`(?!\s+(?:the|an?|its?|my|out)\b)`;
// After "you", "we" or "but" the next word is the verb, and a past one reports: "we never worked on it".
const IRREGULAR_PAST =
  'said|told|saw|knew|went|made|thought|took|gave|came|wrote|ran|found|heard|meant|felt|sent|built';
const PAST_VERB = String.raw`(?:(?!(?:embed|shred)\b)\w+[a-df-z]ed|${IRREGULAR_PAST})\b`;
const DIRECTING_NEVER = new RegExp(
  String.raw`(?<=^|[,;:.!]\s*|\b(?:and|so|or|then|please|pls|just|must|should|shall)\s+)${NEVER_WORD}` +
    String.raw`|(?<=^|[,;:.!]\s*)${NEVER_THING}|(?<=\b(?:you|we|but)\s+)${NEVER_WORD}(?!${PAST_VERB})` +
    // "Keys should be rotated but never reused" orders with a past verb.
    String.raw`|(?<=\b(?:must|should|shall)\s+be\s[^.;!?]{0,120}\bbut\s+)${NEVER_WORD}`,
  'i',
);
// A person's rule pins into every later session, so it needs words that outlast the task: "must" or
// "make sure" alone orders the work at hand, and "she has never used it" describes.
const PERSON_RULE_PATTERNS = [
  DIRECTING_NEVER,
  RULE_LABEL,
  /\b(?:from now on|going forward|from here on)\b/i,
  // "We'll do the mobile layout in future" plans work and orders none.
  /(?<!\b(?:we|i|let's|maybe)\b.*)\bin future\b/i,
  // "I told you to." points at an order and gives none; "I told you: ..." gives one.
  /\bi(?:'ve| have)?\s+told you\b(?!\s*(?:[.!?)]|$)|\s+(?:to|so|that)\s*(?:[.,;:!?)]|$))/i,
];
const ERROR_PATTERNS = [
  /\b(?:error|bug|gotcha|watch out|careful|warning|caveat|trap):\s/i,
  /\b(?:this broke|this breaks|this will break|broke because)\s/i,
  /\bthe (?:issue|problem|fix) (?:is|was)\s/i,
  /\b(?:don't forget|easy to miss):\s/i,
];
const PREFERENCE_PATTERNS = [
  /\b(?:prefer|use)\s+.+\s+(?:instead of|over|not)\s+/i,
  /\b(?:prefer|don't use|avoid|skip)\s/i,
  /\b(?:we(?:'re| are)\s+using|the stack is|we use)\s/i,
];
const CATEGORIES = [
  ['decision', DECISION_PATTERNS],
  ['rule', RULE_PATTERNS],
  [ERROR_TAG, ERROR_PATTERNS],
  ['preference', PREFERENCE_PATTERNS],
] as const;
// A person's standing words win: "from now on we use pnpm" is a rule, not one decision.
const PERSON_CATEGORIES = [
  ['rule', PERSON_RULE_PATTERNS] as const,
  ...CATEGORIES.filter(([category]) => category !== 'rule'),
];
const MAX_CHARS = 500;
const BULLET = /^(?:[-*]|\d+\.)\s+(?:\[[ xX]\]\s+)?(.+)/;
const LABEL = /^(?:decision|rule|error|bug|gotcha|important|critical|remember|plan):/i;
const CONTINUED_LEAD = /^(?:[a-z]|\((?!\w{1,2}\)))/;
const SENTENCE_END = /[.!?]["')\]]*$/;
const SPEC_HEADING_PATTERNS = [
  new RegExp(
    String.raw`^#+\s*(?:features?|requirements?|specs?|specifications?|plan|design|architecture|interface|api|todo|` +
      String.raw`tasks?|implementation|notes?)(?:\s|:|$)`,
    'i',
  ),
  /^(?:features?|requirements?|specs?|specifications?|plan|design|tasks?|implementation)(?:\s*:|$)/i,
];
// A list item may open a fence on its own line: "- ```", "+ ```" or "1) ```" (CommonMark markers).
const FENCE_OPEN = /^(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}|~{3,})(.*)$/;
const INDENTED_CODE = /^(?: {4}|\t)(?!\s*(?:[-*+]|\d+[.)])\s)/;
const FENCE_CLOSE = /^(`{3,}|~{3,})\s*$/;
// Inline code and abbreviation dots never end a sentence; "etc." does when a capital follows.
const NO_BREAK = /(`+)[^`\n]+\1|\b(?:[Ee]\.g|[Ii]\.e|[Vv]s|[Cc]f)\.|\betc\.(?=\s+[a-z])/g;

// Pasted text is not the speaker's own; an unclosed block runs to the end.
const PASTED_BLOCK = /<pasted_content\b[^>]*>[\s\S]*?(?:<\/pasted_content>|$)/g;

/** Whether a line is program output, not the speaker's words. */
export type NoiseCheck = (line: string, sentenceOpen: boolean) => boolean;

const LOG_LEAD =
  /^(?:\d{4}-\d\d-\d\d|\[\d|at [\w$.<>]+ ?\(|(?:[A-Za-z]:)?[^\s:]*[/\\.][^\s:]*:\d+|\$ |> )/;

/** A line of program output, not prose: the lead of a log, trace or prompt line, or few letters
 * unless the sentence above is still open, as before a numeric condition. */
export function isLogLine(line: string, sentenceOpen: boolean): boolean {
  if (LOG_LEAD.test(line.trimStart())) return true;
  const marks = line.replace(/\s/g, '');
  const letters = marks.match(/\p{L}/gu)?.length ?? 0;
  return !sentenceOpen && letters < 0.4 * marks.length;
}

/** CommonMark fences: a backtick run with a backtick after it is inline code, and only a bare
 * run as long closes. A line `isNoise` drops also ends the paragraph above it; it is told when
 * the prose above left its sentence open, so it can keep a condition with few letters. */
export function proseOnly(text: string, isNoise: NoiseCheck = () => false): string {
  let fence: string | null = null;
  let afterProse = false;
  let previous: string | undefined;
  return text
    .replace(PASTED_BLOCK, '\n')
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trimStart();
      if (fence !== null) {
        const close = trimmed.match(FENCE_CLOSE);
        if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
        afterProse = false;
        return '';
      }
      const open = trimmed.match(FENCE_OPEN);
      if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
        fence = open[1];
        afterProse = false;
        return '';
      }
      // Quotes, table rows and indented code are not the speaker's own; indented code cannot
      // interrupt a paragraph or list item.
      // A colon introduces what follows, so output shown after one stays noise.
      const sentenceOpen =
        afterProse &&
        previous !== undefined &&
        !previous.endsWith(':') &&
        leftOpen(previous, trimmed);
      const dropped =
        isNoise(line, sentenceOpen) ||
        /^\s*[>|]/.test(line) ||
        (!afterProse && INDENTED_CODE.test(line));
      afterProse = !dropped && trimmed !== '' && !/^#{1,6}(?:\s|$)/.test(trimmed);
      previous = trimmed.trimEnd();
      return dropped ? '' : line;
    })
    .join('\n');
}

function masked(text: string): string {
  return text.replace(NO_BREAK, (span) => 'x'.repeat(span.length));
}

/** The text above has not ended its sentence; "e.g." at its end has not. */
export function leftOpen(previous: string, next: string): boolean {
  return !SENTENCE_END.test(masked(`${previous} ${next}`).slice(0, previous.length));
}

/** A lowercase or bracketed line, but not an enumerator like "(1)", continues the line above
 * only when that line left its sentence open. */
export function continues(line: string, previous: string | undefined): boolean {
  if (previous === undefined || !CONTINUED_LEAD.test(line) || LABEL.test(line)) return false;
  return leftOpen(previous, line);
}

/** The sorted offsets of the `**` markers a reading of a line removes. */
type Cutter = (line: string) => number[];

/** What capture read before it removed bold markers. */
const keepAll: Cutter = () => [];

/** Offsets of each `**` that pairs with the nearest opener before it. */
function pairedBold(line: string): number[] {
  const paired: number[] = [];
  const openers: number[] = [];
  // Blanked code spans keep every offset, so the markers found here are cut from the source.
  for (const marker of strongMarkers(blankCodeSpans(line, '`'))) {
    if (marker.inWord) continue;
    const opener = marker.close ? openers.pop() : undefined;
    if (opener !== undefined) paired.push(opener, marker.index);
    else if (marker.open) openers.push(marker.index);
  }
  return paired;
}

/** The segmenter splits after "**Label.**" and leaves the closing `**` on the next rule, so each
 * real pair goes; a glob, `2**10` or `**kwargs` has no partner and stays as written. */
const boldPairs: Cutter = (line) => pairedBold(line).sort((a, b) => a - b);

/** `text` without its paired bold markers, which can split an address or key past the scrubber. */
export function withoutBold(text: string): string {
  return text
    .split('\n')
    .map((line) => cutOut(line, boldPairs(line)))
    .join('\n');
}

/** `line` without the two characters at each of the sorted `cuts`, built in one pass. */
function cutOut(line: string, cuts: readonly number[]): string {
  let out = '';
  let kept = 0;
  for (const at of cuts) {
    out += line.slice(kept, at);
    kept = at + 2;
  }
  return out + line.slice(kept);
}

/** How many of the sorted `values` are at most `limit`. */
export function countUpTo(values: readonly number[], limit: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (values[middle] <= limit) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** A line of text and where it starts in the prose. */
interface Piece {
  text: string;
  at: number;
}

/** The text of a prose block with its markers cut, where each sentence of it starts, and where a
 * range of it came from. */
interface Block {
  readonly text: string;
  readonly sentenceStarts: readonly number[];
  sourceOf(from: number, to: number): [number, number];
}

function blockOf(pieces: readonly Piece[], cuts: Cutter): Block {
  const raw = pieces.map((piece) => piece.text).join(' ');
  const cutAt = cuts(raw);
  // The sentences are those 3.1.0 split from the uncut text, so a removed `**` merges none: ICU
  // breaks "**.Always" but not "n.Always". Masking keeps offsets.
  const cutEnds = cutAt.map((at) => at + 2);
  const sentenceStarts = [
    ...new Intl.Segmenter('en', { granularity: 'sentence' }).segment(masked(raw)),
  ].map(({ index }) => index - 2 * countUpTo(cutEnds, index));
  // Where each cut sits in the cut text, and where each piece starts in the raw text.
  const shifted = cutAt.map((at, k) => at - 2 * k);
  const starts: number[] = [];
  let sum = 0;
  for (const piece of pieces) {
    starts.push(sum);
    sum += piece.text.length + 1;
  }
  const toProse = (rawIndex: number): number => {
    const k = Math.max(0, countUpTo(starts, rawIndex) - 1);
    return pieces[k].at + Math.min(rawIndex - starts[k], pieces[k].text.length);
  };
  return {
    text: cutOut(raw, cutAt),
    sentenceStarts,
    sourceOf: (from, to) => [
      toProse(from + 2 * countUpTo(shifted, from)),
      toProse(to + 2 * countUpTo(shifted, to - 1)),
    ],
  };
}

function proseBlocks(prose: string, cuts: Cutter): Block[] {
  const blocks: Block[] = [];
  let pending: Piece[] = [];
  // Cut once the lines are joined, as a spec bullet is, so a bold pair that wraps a line goes whole.
  const flush = (): void => {
    if (pending.length > 0) blocks.push(blockOf(pending, cuts));
    pending = [];
  };
  let offset = 0;
  for (const line of prose.split('\n')) {
    const trimmed = line.trim();
    const end = offset + line.trimEnd().length;
    offset += line.length + 1;
    if (!trimmed || /^#+\s/.test(trimmed)) {
      flush();
      continue;
    }
    const bullet = trimmed.match(BULLET);
    if (bullet || !continues(trimmed, pending.at(-1)?.text)) flush();
    const text = bullet?.[1] ?? trimmed;
    pending.push({ text, at: end - text.length });
  }
  flush();
  return blocks;
}

/** Each sentence of a block, trimmed, with where it starts in the block text. */
function completeSentences({
  text,
  sentenceStarts,
}: Block): Array<{ sentence: string; at: number }> {
  return sentenceStarts.map((start, k) => {
    const piece = text.slice(start, sentenceStarts[k + 1] ?? text.length);
    return { sentence: piece.trim(), at: start + piece.length - piece.trimStart().length };
  });
}

/** A sentence as `statedSentences` reads it, and its range of the prose. */
export interface PlacedSentence {
  readonly text: string;
  readonly from: number;
  readonly to: number;
}

interface PlacedText {
  readonly prose: string;
  readonly sentences: readonly PlacedSentence[];
  /** Where a part of the text, such as a quote, is left out of the prose. */
  readonly cuts: readonly number[];
}

/** Stands for a pasted block while the cuts are counted. */
const LEFT_OUT = '\ufffc';

/** Every sentence of `text`, with the prose that the ranges of its items count in. */
export function placedSentences(text: string): PlacedText {
  const prose = proseOnly(text);
  const sentences = proseBlocks(prose, boldPairs).flatMap((block) =>
    completeSentences(block)
      .filter(({ sentence }) => sentence !== '')
      .map(({ sentence, at }) => {
        const [from, to] = block.sourceOf(at, at + sentence.length);
        return { text: sentence, from, to };
      }),
  );
  const source = text.replace(PASTED_BLOCK, `${LEFT_OUT}\n`).split(/\r?\n/);
  const cuts: number[] = [];
  let at = 0;
  for (const [i, line] of prose.split('\n').entries()) {
    if (line === '' && source[i].trim() !== '') cuts.push(at);
    at += line.length + 1;
    if (source[i].endsWith(LEFT_OUT)) cuts.push(at);
  }
  return { prose, sentences, cuts };
}

// A "(" after ":" or ";" is an emoticon, and one with a quote mark on both sides is quoted text.
function opensAside(text: string, at: number): boolean {
  const before = text[at - 1] ?? '';
  const quoted = QUOTE_MARK.test(before) && QUOTE_MARK.test(text[at + 1] ?? '');
  return text[at] === '(' && !/[:;]/.test(before) && !quoted;
}

// A sentence starts inside a cut aside: an unclosed "(" before it, an aside-closing ")" in it, and
// a word after that ")".
function asideCutter(block: string): (sentence: string, at: number) => boolean {
  const blanked = blankCodeSpans(block);
  let depth = 0;
  let seen = 0;
  return (sentence, at) => {
    while (seen < at) {
      if (opensAside(blanked, seen)) depth++;
      else if (blanked[seen] === ')') depth = Math.max(0, depth - 1);
      seen++;
    }
    if (depth === 0) return false;
    const close = asideCloseOffset(sentence);
    return close >= 0 && /[\p{L}\p{N}]/u.test(sentence.slice(close + 1));
  };
}

function insideBrackets(lead: string): boolean {
  return (lead.match(/[([{]/g) ?? []).length > (lead.match(/[)\]}]/g) ?? []).length;
}

function extractFromPatterns(
  sentence: string,
  patterns: readonly RegExp[],
  category: string,
): ExtractedItem | null {
  // A keyword inside brackets does not support a detached assertion; a later one outside them still
  // does.
  const keyed = patterns.some((pattern) =>
    [...sentence.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))].some(
      (match) => !insideBrackets(sentence.slice(0, match.index)),
    ),
  );
  if (!keyed) return null;
  const content = statedText(sentence);
  return content.length <= MAX_CHARS ? { content, category, tags: [category, 'captured'] } : null;
}

/** The sentences a pattern reads in `text`: wrapped lines joined, bold cut, and none that starts
 * inside a cut aside. */
export function statedSentences(text: string, isNoise?: NoiseCheck): string[] {
  return proseBlocks(proseOnly(text, isNoise), boldPairs).flatMap((block) => {
    const cutByAside = asideCutter(block.text);
    return completeSentences(block)
      .filter(({ sentence, at }) => !cutByAside(sentence, at))
      .map(({ sentence }) => sentence);
  });
}

/** Picked sentences of one turn through the gates a pattern sentence meets, or null; one sentence
 * gives its pattern item's text, so held rows and bold twins match it. */
export function pickedText(sentences: readonly string[]): string | null {
  const kept = sentences.filter((sentence) => !sentence.endsWith('?'));
  if (kept.length === 0) return null;
  const content = statedText(kept.join(' '));
  return content.length <= MAX_CHARS && assessAutomaticMemory(content).accepted ? content : null;
}

/** An item and the range of the prose it came from. */
interface Sourced {
  readonly item: ExtractedItem;
  readonly from: number;
  readonly to: number;
}

function extractSpecSections(prose: string, cuts: Cutter): Sourced[] {
  const bullets: Array<Piece & { to: number }> = [];
  let inSpecSection = false;
  let open = false;
  let offset = 0;
  for (const line of prose.split('\n')) {
    const trimmed = line.trim();
    const end = offset + line.trimEnd().length;
    offset += line.length + 1;
    if (SPEC_HEADING_PATTERNS.some((pattern) => pattern.test(trimmed))) {
      inSpecSection = true;
      open = false;
      continue;
    }
    if (/^#+\s/.test(trimmed) || /^[A-Z][a-z]+:$/.test(trimmed)) inSpecSection = false;
    const bullet = trimmed.match(BULLET);
    const last = bullets.at(-1);
    const wrapped: boolean =
      inSpecSection &&
      open &&
      !bullet &&
      trimmed !== '' &&
      (/^\s/.test(line) || continues(trimmed, last?.text));
    if (inSpecSection && bullet) {
      const text = bullet[1].trim();
      bullets.push({ text, at: end - text.length, to: end });
    } else if (wrapped && last) {
      last.text += ` ${trimmed}`;
      last.to = end;
    }
    open = inSpecSection && (bullet !== null || wrapped);
  }
  // Cut once the lines are joined, so a pair that wraps a line goes whole.
  return bullets
    .map(({ text, at, to }) => ({ content: cutOut(text, cuts(text)), from: at, to }))
    .filter(({ content }) => content.length <= MAX_CHARS && !content.endsWith('?'))
    .map(({ content, from, to }) => ({
      item: { content, category: 'spec', tags: ['spec', 'captured'] },
      from,
      to,
    }));
}

// A reply can state how the person wants the work done with no rule word, so it is kept for recall.
const ANY_STATEMENT = [/\S/];
// A kept reply names code or limits a choice; a thanks or a pasted test count does neither.
const CODE_CUE = /`|\w[\\/]\w|\w\.[A-Za-z]|\w_\w|\w\(|[<>{}[\]=]|(?:^|\s)--?[A-Za-z]/;
const LIMIT_CUE =
  /n't\b|\b(?:not|no longer|instead|rather|only|stop|unless|before|after|until|without|except)\b/i;
// Praise names code too ("Thanks, `src/cache.ts` looks good"); a thanks that goes on to direct is kept.
// SHORTCUT: word shapes, not meaning; the opt-in model capture is the upgrade path.
const ACK_LEAD = /^(?:thanks|thank you|ok(?:ay)?|great|nice|perfect|cool|lgtm)\b[\s,.!:-]*/i;
const NOT_A_DIRECTIVE = /^(?:for|on|to|so|the|a|an|this|that|it|its|you|your|i|we|all|really)\b/i;
const APPROVAL = /^(?:\S+\s+){0,3}(?:looks?|works?|worked)\s+(?:good|great|fine|right|now)\b/i;
// Pasted output opens on a file:line, a stack frame or an error word, or holds a file:line:col
// (a compiler arrow line) or an assertion message.
const LOG_CUE = new RegExp(
  [
    String.raw`^#\d+\s|^\S*\w\.[A-Za-z]+:\d+|\w\.[A-Za-z]+:\d+:\d+`,
    String.raw`^(?:\w*Error(?:\s+[A-Z]+\d+|\s*\[[^\]]*\])?:|error(?:\[\w+\])?:|warning:|FAIL|Traceback)`,
    String.raw`\bexpected\b.+\bto (?:be|equal|have)\b`,
  ].join('|'),
);

/** A thanks with no directive after it, or a short "X looks good". */
function isPraise(content: string): boolean {
  const lead = ACK_LEAD.exec(content);
  const rest = lead ? content.slice(lead[0].length) : content;
  if (APPROVAL.test(rest)) return true;
  if (!lead) return false;
  return rest.split(/\s+/).filter(Boolean).length <= 3 || NOT_A_DIRECTIVE.test(rest);
}

/** A statement in a reply worth keeping: 2 words when it names code, 4 with a limiting word. */
function followUpItem(sentence: string, category: string): ExtractedItem | null {
  const item = extractFromPatterns(sentence, ANY_STATEMENT, category);
  if (!item) return null;
  const { content } = item;
  const limits = LIMIT_CUE.test(content);
  if (LOG_CUE.test(content) || (isPraise(content) && !limits)) return null;
  const words = content.split(/\s+/).length;
  const kept = (words >= 2 && CODE_CUE.test(content)) || (words >= 4 && limits);
  return kept ? { ...item, tags: [...item.tags, 'follow-up'] } : null;
}

const CORRECTION_LABEL = new RegExp(String.raw`^(?:${CORRECTIONS}):\s*`, 'i');

/** A labelled correction ("No: ...") as one rule, from the label to the first sentence with a reason.
 *  "No: only change `x.ts`." is a one-off order, so a span with no reason pins nothing. */
function labelledRule(
  sentences: ReadonlyArray<{ sentence: string }>,
  skipped: readonly boolean[],
  start: number,
): { item: ExtractedItem; end: number } | null {
  if (!CORRECTION_LABEL.test(sentences[start].sentence)) return null;
  let end = start;
  while (end < sentences.length && !skipped[end] && !/\bbecause\b/i.test(sentences[end].sentence)) {
    end++;
  }
  if (end === sentences.length || skipped[end]) return null;
  const content = statedText(
    sentences
      .slice(start, end + 1)
      .map(({ sentence }) => sentence)
      .join(' '),
  );
  if (content.split(/\s+/).length < 4 || content.length > 2 * MAX_CHARS || LOG_CUE.test(content)) {
    return null;
  }
  return { item: { content, category: 'rule', tags: ['rule', 'captured', 'follow-up'] }, end };
}

/** What a sentence holds; in a reply a preference that names code or limits a choice is a rule. A
 *  statement with no such word stays a note: most replies are one-off orders, and a rule pins. */
function sentenceItem(
  sentence: string,
  followUp: boolean,
  fromUser: boolean,
): ExtractedItem | null {
  const hit =
    (fromUser ? PERSON_CATEGORIES : CATEGORIES)
      .map(([category, patterns]) => extractFromPatterns(sentence, patterns, category))
      .find((found) => found !== null) ?? null;
  const item =
    !followUp || (hit !== null && hit.category !== 'preference')
      ? hit
      : (followUpItem(sentence, hit === null ? CAPTURED_NOTE_TAG : 'rule') ?? hit);
  // A person's rule word that does not outlast the task stays a note, which a matching prompt recalls.
  return (
    item ?? (fromUser ? extractFromPatterns(sentence, RULE_PATTERNS, CAPTURED_NOTE_TAG) : null)
  );
}

// The items of the spec bullets first, then those of each prose block.
function extractSourced(text: string, cuts: Cutter, followUp = false, fromUser = false): Sourced[] {
  const prose = proseOnly(text);
  const found = extractSpecSections(prose, cuts);
  for (const block of proseBlocks(prose, cuts)) {
    const cutByAside = asideCutter(block.text);
    const sentences = completeSentences(block);
    // A question asks rather than states; far over the bound, skip before any pattern runs.
    const skipped = sentences.map(
      ({ sentence, at }) =>
        sentence.endsWith('?') || sentence.length > 2 * MAX_CHARS || cutByAside(sentence, at),
    );
    for (let i = 0; i < sentences.length; i++) {
      if (skipped[i]) continue;
      const { sentence, at } = sentences[i];
      const labelled = followUp && fromUser ? labelledRule(sentences, skipped, i) : null;
      const item = labelled?.item ?? sentenceItem(sentence, followUp, fromUser);
      const last = labelled ? sentences[labelled.end] : sentences[i];
      if (labelled) i = labelled.end;
      if (item) {
        const [from, to] = block.sourceOf(at, last.at + last.sentence.length);
        found.push({ item, from, to });
      }
    }
  }
  return found;
}

/** Captures complete supported statements, each text parsed alone so a fence or heading in one never reaches the next.
 *  The first `userTexts` texts are a person's own words; on a repeat their copy wins, so it keeps `fromUser`,
 *  and a copy that is their rule wins over one that is not.
 *  From `firstFollowUp` on, those words answer the agent's work, so a statement in them can be kept as a note.
 *  `neighbours`, when given, finds what stood beside each item of a text. */
export function extractFromTexts(
  texts: readonly string[],
  userTexts = 0,
  firstFollowUp = userTexts,
  neighbours?: (text: string) => (from: number, to: number) => Beside | undefined,
): ExtractedItem[] {
  const items = texts.flatMap((text, i) => {
    const found = extractSourced(
      text,
      boldPairs,
      i >= firstFollowUp && i < userTexts,
      i < userTexts,
    );
    const besideOf = found.length > 0 ? neighbours?.(text) : undefined;
    return found.map(({ item, from, to }) => {
      const beside = besideOf?.(from, to);
      const placed = beside ? { ...item, beside } : item;
      return i < userTexts
        ? { ...placed, fromUser: true, turnsFromEnd: userTexts - 1 - i }
        : placed;
    });
  });
  return oncePerText(latestCopies(items), (item) => assessAutomaticMemory(item.content).accepted);
}

/** A text an older capture, which kept every bold marker, stored for a line, and what capture
 * extracts from that line now. */
export interface BoldTwin {
  readonly old: string;
  readonly clean: string;
}

/** The items of one kind, in text order and so sorted by where they end. */
interface Track {
  readonly items: readonly Sourced[];
  readonly ends: readonly number[];
}

function trackOf(items: readonly Sourced[]): Track {
  return { items, ends: items.map(({ to }) => to) };
}

/** The items of `track` whose range overlaps [from, to). */
function overlapping(track: Track, from: number, to: number): Sourced[] {
  const found: Sourced[] = [];
  for (
    let k = countUpTo(track.ends, from);
    k < track.items.length && track.items[k].from < to;
    k++
  ) {
    found.push(track.items[k]);
  }
  return found;
}

/** Whether each range covers the other, but for markers, spaces and sentence marks at the edges. */
function sameSpan(prose: string, a: Sourced, b: Sourced): boolean {
  const gap = (x: number, y: number): string => prose.slice(Math.min(x, y), Math.max(x, y));
  return /^[\s*.!?]*$/.test(gap(a.from, b.from)) && /^[\s*.!?]*$/.test(gap(a.to, b.to));
}

/** The twins of `texts`: each old item pairs, one to one, with the new item of the same span, the
 * same category first and then the larger overlap; a pair whose texts differ. A new item that
 * holds more or less than the old one is no twin, or a held row would block a rule it lacks. */
export function boldTwins(texts: readonly string[], scrub: (text: string) => string): BoldTwin[] {
  const twins: BoldTwin[] = [];
  for (const text of texts.filter((t) => t.includes('**'))) {
    const prose = proseOnly(text);
    const fresh = extractSourced(text, boldPairs);
    // Spec bullets and prose sentences overlap each other, so each kind keeps its own order.
    const tracks = [trackOf(fresh.filter(({ item }) => item.category === 'spec'))];
    tracks.push(trackOf(fresh.filter(({ item }) => item.category !== 'spec')));
    const taken = new Set<Sourced>();
    for (const sourced of extractSourced(text, keepAll)) {
      const { item: old, from, to } = sourced;
      const size = (found: Sourced): number => Math.min(found.to, to) - Math.max(found.from, from);
      const same = (found: Sourced): number => Number(found.item.category === old.category);
      const [match] = tracks
        .flatMap((track) => overlapping(track, from, to))
        .filter((found) => !taken.has(found) && sameSpan(prose, found, sourced))
        .sort((a, b) => same(b) - same(a) || size(b) - size(a));
      if (match === undefined) continue;
      taken.add(match);
      if (old.content !== match.item.content) {
        twins.push({ old: old.content, clean: scrub(match.item.content) });
      }
    }
  }
  return twins;
}
