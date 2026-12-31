// Cuts a note into the units recall shows a piece by: a sentence, or a code block or table that stays
// whole. A unit of a list, block or table carries the line right over it, which can hold the "never".

interface Range {
  readonly from: number;
  readonly to: number;
}

/** A range of the note, with what to repeat above it when it is shown apart from what stands before it. */
export interface Unit extends Range {
  /** The line right over its list, block or table; an empty range when that line is not clear. */
  readonly lead?: Range;
  /** Where its paragraph, list item or block starts. */
  readonly line: number;
  /** The opening of a cut block, or the head of a cut table, for a part that is not the first. */
  readonly opening?: string;
  /** The fence that closes a cut block, for a part that is not the last. */
  readonly closing?: string;
}

/** The length a sentence is cut at. */
export const MAX_SENTENCE = 400;
const MAX_BLOCK = 800;
/** The length up to which a line over a list shows whole. */
const MAX_LEAD = 400;
// Backticks that close on the same line are code in a sentence.
const FENCE = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}(?=[^`]*$)|~{3,})/;
const TABLE_ROW = /^\s*\|/;
const TABLE_RULE = /^\s*\|[\s:|-]*$/;
const BLANK = /^[\s>]*$/;
const WORDS = /[\p{L}\p{N}]/u;
const LIST_ITEM = /^\s*(?:>\s*)*(?:[-*+•–]|\d+[.)])\s+/;
const HEADING = /^\s*(?:#{1,6}\s|\*\*[^*]+\*\*:?\s*$)/;
const ENDED = /[.!?:;。！？：]["')\]*_”’`]*\s*$/;
const COLON_END = /[:：][\s*_]*$/;
const CLOSERS = `"')\\]*_”’`;
// "e.g. a file" and the "12." of a list item are no end.
const NOT_SHORT = '(?<!\\b(?:e\\.g|i\\.e|vs|cf|approx|no|dr|mrs?|ms|st)\\.)';
const NOT_ITEM_NUMBER = '(?<!^\\s*(?:\\d{1,9}|[a-z])\\.)';
// A full stop of Chinese or Japanese has no space after it. What follows an end is looked at first, so
// a long run of closing marks is read once and not once per mark.
const SENTENCE_BREAK = new RegExp(
  `(?<!\\s)(?=\\s)(?<=[.!?…।۔؟][${CLOSERS}]*)${NOT_SHORT}${NOT_ITEM_NUMBER}\\s+|` +
    `(?=[^\\s${CLOSERS}」』。！？｡])(?<=[。！？｡][${CLOSERS}」』]*)`,
  'iu',
);

interface Line {
  readonly from: number;
  readonly text: string;
}

function linesOf(text: string): Line[] {
  let from = 0;
  return text.split('\n').map((line) => {
    const at = from;
    from += line.length + 1;
    return { from: at, text: line };
  });
}

const quotesOf = (line: string): number => /^[\s>]*/.exec(line)![0].replaceAll(/\s/g, '').length;
const indentOf = (line: string): number => /^[\s>]*/.exec(line)![0].length;
const endOf = (line: Line): number => line.from + line.text.length;

/** The unit without the blanks at its ends; nothing when it is all blank. */
function unitOf(text: string, unit: Unit): Unit[] {
  const part = text.slice(unit.from, unit.to);
  const from = unit.from + part.length - part.trimStart().length;
  const to = unit.from + part.trimEnd().length;
  return to > from ? [{ ...unit, from, to }] : [];
}

/** Where a range longer than `max` is cut: at its last line break, as a line can start with "never", else
 * after its last space, and never inside a surrogate pair. */
function cutPoint(text: string, from: number, max: number): number {
  const part = text.slice(from, from + max + 1);
  const line = part.lastIndexOf('\n');
  if (line > 0) return from + line;
  const space = part.lastIndexOf(' ');
  if (space > max / 2) return from + space;
  const unit = text.charCodeAt(from + max);
  return from + max - (unit >= 0xdc00 && unit <= 0xdfff ? 1 : 0);
}

function sentencesOf(text: string, line: Line, lead?: Range): Unit[] {
  const units: Unit[] = [];
  let from = line.from;
  for (const sentence of line.text.split(SENTENCE_BREAK)) {
    from = text.indexOf(sentence, from);
    const to = from + sentence.length;
    while (to - from > MAX_SENTENCE) {
      const cut = cutPoint(text, from, MAX_SENTENCE);
      units.push(...unitOf(text, { from, to: cut, lead, line: line.from }));
      from = cut;
    }
    units.push(...unitOf(text, { from, to, lead, line: line.from }));
    from = to;
  }
  return units;
}

/** The last line of the fenced block or table that opens at `first`. A chat can close a block behind its
 * last line of code. A fence that nothing closes opens no block, so no text after it counts as code. */
function blockEnd(lines: readonly Line[], first: number, fence: string | undefined): number {
  let last = first + 1;
  if (fence === undefined) {
    while (last < lines.length && TABLE_ROW.test(lines[last].text)) last++;
    return last - 1;
  }
  while (last < lines.length && !lines[last].text.includes(fence)) last++;
  return last < lines.length ? last : first;
}

const isPlain = ({ text }: Line): boolean =>
  text.trim() !== '' && ![FENCE, TABLE_ROW, LIST_ITEM, HEADING].some((mark) => mark.test(text));

/** Where the text of a list item starts. */
const textColumn = (line: string): number | undefined =>
  WORDS.test(line) ? LIST_ITEM.exec(line)?.[0].length : undefined;

/** Whether `line` is set in under the list item over it, but no further than the item's text. */
function isSetIn(line: string, item: string): boolean {
  const column = textColumn(item);
  const indent = indentOf(line);
  const isInside = column !== undefined && indent <= column && indent >= indentOf(item) + 2;
  return isInside && quotesOf(line) === quotesOf(item);
}

/** Whether `line` surely goes on with the item over it, whatever that one ends with. */
const goesOn = (line: string, item: string): boolean =>
  isSetIn(line, item) && /^[\s>]*\p{Ll}/u.test(line);

/** Whether a commit body or an email broke this line at its width, in the middle of a sentence. */
function isBroken(line: string): boolean {
  const { length } = line.trimEnd();
  return length >= 40 && length <= 100 && !ENDED.test(line);
}

/** The last line of the paragraph part that `first` opens and that a width broke. */
function joinedEnd(lines: readonly Line[], first: number): number {
  let last = first;
  if (HEADING.test(lines[first].text)) return last;
  const isItem = textColumn(lines[first].text) !== undefined;
  while (
    last + 1 < lines.length &&
    isBroken(lines[last].text) &&
    isPlain(lines[last + 1]) &&
    indentOf(lines[last + 1].text) >= indentOf(lines[first].text) &&
    (!isItem || isSetIn(lines[last + 1].text, lines[first].text))
  ) {
    last++;
  }
  return last;
}

/** A short block as one unit; a long one in groups of lines, each between the block's own marks. */
function blockUnits(
  text: string,
  block: readonly Line[],
  { fence, lead }: { readonly fence: string | undefined; readonly lead?: Range },
): Unit[] {
  const [first] = block;
  const whole = { from: first.from, to: endOf(block[block.length - 1]), lead, line: first.from };
  if (whole.to - whole.from <= MAX_BLOCK) return unitOf(text, whole);
  // Rows repeat under a head only when a rule shows that it is one.
  const isHeaded = TABLE_RULE.test(block.at(1)?.text ?? '');
  const head = isHeaded ? `${first.text}\n${block[1].text}` : undefined;
  const start = fence ?? head;
  const units: Unit[] = [];
  let at = 0;
  while (at < block.length) {
    const { from } = block[at];
    let last = at;
    while (last + 1 < block.length && endOf(block[last + 1]) - from <= MAX_SENTENCE) last++;
    const opening = at === 0 ? undefined : start;
    const closing = last === block.length - 1 ? undefined : fence;
    const to = endOf(block[last]);
    // One line longer than a unit is cut at its spaces, as a sentence is.
    const parts =
      last === at && to - from > MAX_BLOCK
        ? sentencesOf(text, block[at], lead)
        : unitOf(text, { ...whole, from, to });
    for (const part of parts) units.push({ ...part, opening, closing });
    at = last + 1;
  }
  return units;
}

/** Where the first of `parts` starts that is no further than MAX_LEAD from the end of `line`. */
function tailOf(line: string, parts: readonly string[]): number | undefined {
  let at = 0;
  for (const part of parts) {
    at = line.indexOf(part, at);
    if (line.length - at <= MAX_LEAD) return at;
    at += part.length;
  }
  return undefined;
}

/** What of a line stands over a list: all of it, or the last whole sentences of a long one. A cut in a
 * sentence could take its "never" out, so a longer sentence gives its last lines, or nothing. */
function sayingOf({ from, text }: Line): Range {
  const line = text.trimEnd();
  const start = tailOf(line, line.split(SENTENCE_BREAK)) ?? tailOf(line, line.split('\n'));
  return { from: from + (start ?? line.length), to: from + line.length };
}

/** The blanks before a line, a tab as four of them. */
const marginOf = (line: string): number =>
  /^[\s>]*/.exec(line)![0].replaceAll('>', '').replaceAll('\t', '    ').length;

interface List {
  readonly margin: number;
  readonly mark: string;
  /** The number of its last item, 0 for a bullet. */
  readonly number: number;
  readonly lead?: Range;
}

/** Finds the line right over each list, block and table while the lines of a note go by in order. A line
 * over a list holds for the items right under it, until anything else but an item comes. After that, or
 * when two readings are possible, it gives the empty range at which a new part starts. */
class LeadFinder {
  /** The open lists, the outer one first. */
  private lists: readonly List[] = [];
  private last?: Range;
  /** The list of the item that comes next. */
  private next?: List;
  private lastText = '';
  /** Whether an item went by since the last heading. */
  private isAfterList = false;

  /** The line over `text`, which is an item, a block or a table. */
  over(text: string): Range | undefined {
    this.next = textColumn(text) === undefined ? undefined : this.listOf(text);
    return this.next ? this.next.lead : this.last;
  }

  pass(line: Line): void {
    const { text } = line;
    if (goesOn(text, this.lastText) && !COLON_END.test(text)) return;
    const list = this.next;
    this.next = undefined;
    const isBlock = TABLE_ROW.test(text) || FENCE.test(text);
    if (list) {
      this.lists = [...this.lists.filter(({ margin }) => margin < list.margin), list];
      this.isAfterList = true;
    } else {
      this.lists = [];
      if (HEADING.test(text) && marginOf(text) === 0) this.isAfterList = false;
    }
    const said = sayingOf(line);
    this.last = !isBlock && WORDS.test(text) ? said : { from: said.to, to: said.to };
    this.lastText = text;
  }

  private listOf(text: string): List {
    const { lists, last } = this;
    const margin = marginOf(text);
    const [start] = LIST_ITEM.exec(text)!;
    const mark = start.replaceAll(/[\s\d]/g, '');
    const number = Number(/\d+/.exec(start)?.[0] ?? 0);
    const own = { margin, mark, number, lead: last };
    const unclear = { margin, mark, number, lead: last && { from: last.to, to: last.to } };
    if (lists.length === 0) return last === undefined || this.isOver(text) ? own : unclear;
    const over = marginOf(this.lastText);
    if (margin >= over + 2) return own;
    // An item that ends in a colon can be the title of the items after it.
    const isTitle = margin === over && COLON_END.test(this.lastText);
    const open = lists.find((list) => list.margin === margin && list.mark === mark);
    // A lower number starts another list, and the numbered item over it can be its title.
    return open && !isTitle && number >= open.number ? { ...open, number } : unclear;
  }

  /** Whether the line before surely stands over the list that `item` opens. */
  private isOver(item: string): boolean {
    const line = this.lastText;
    return (
      marginOf(line) <= marginOf(item) &&
      quotesOf(line) === quotesOf(item) &&
      (!this.isAfterList || COLON_END.test(line) || HEADING.test(line)) &&
      !/^[\s>]*(?![01]\D)\d/.test(item)
    );
  }
}

/** Every unit of `text`, in order. */
export function unitsOf(text: string): Unit[] {
  const lines = linesOf(text);
  const units: Unit[] = [];
  const leads = new LeadFinder();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (BLANK.test(line.text)) continue;
    const fence = FENCE.exec(line.text)?.[1];
    if (fence !== undefined || TABLE_ROW.test(line.text)) {
      const last = blockEnd(lines, i, fence);
      const block = lines.slice(i, last + 1);
      const lead = leads.over(line.text);
      for (const unit of blockUnits(text, block, { fence, lead })) units.push(unit);
      leads.pass(line);
      i = last;
      continue;
    }
    i = joinedEnd(lines, i);
    const joined = { from: line.from, text: text.slice(line.from, endOf(lines[i])) };
    const lead = LIST_ITEM.test(line.text) ? leads.over(line.text) : undefined;
    for (const unit of sentencesOf(text, joined, lead)) units.push(unit);
    leads.pass(joined);
  }
  return units;
}
