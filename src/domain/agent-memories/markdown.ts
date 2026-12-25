/**
 * Splits one markdown memory file into items (a top-level bullet or a paragraph), each tagged with
 * its heading. Pure.
 */
import { hasCjk } from '../../base/util/tokenize.js';

export interface MarkdownItem {
  readonly heading: string; // nearest heading text above the item, '' when none
  readonly headingSlug: string; // slug of heading, 'top' when heading is ''
  readonly headingLine: string; // the heading's line as the file has it, '' when none
  readonly text: string; // the item text
}

interface Block {
  readonly end: number;
  readonly text: string;
}

const HEADING = /^#{1,6}\s+/;
// Column 0 only: an indented marker is a sub-bullet and stays inside its item.
const BULLET = /^(?:[-*+]|\d+[.)]) /;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
// A backtick fence's info string holds no backtick, so inline code at line start is not a fence.
const FENCE = /^\s*(?:(`{3,})[^`]*|(~{3,}).*)$/;
const MAX_SLUG_LENGTH = 40;
/** A shorter heading, such as `## Release process`, names a section and states nothing. */
const MIN_RULE_WORDS = 4;

/** Lowercase, punctuation runs folded to '-', cut to 40 characters; 'top' when nothing is left. */
export function slugHeading(heading: string): string {
  const slug = heading
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/, '');
  return slug === '' ? 'top' : slug;
}

/** Split markdown into memory items in file order. Headings set context and are no items, but with
 * `keepBareHeadings` one that reads as a rule and has nothing directly under it is an item. */
export function splitMarkdownItems(markdown: string, keepBareHeadings = false): MarkdownItem[] {
  const lines = markdown
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  const items: MarkdownItem[] = [];
  let heading = '';
  let headingSlug = slugHeading(heading);
  let headingLine = '';
  let bare = false;
  const endHeading = (): void => {
    if (!keepBareHeadings || !bare || !readsAsRule(heading)) return;
    items.push({ heading: '', headingSlug: slugHeading(''), headingLine: '', text: headingLine });
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line) || RULE.test(line)) {
      i++;
    } else if (HEADING.test(line)) {
      endHeading();
      bare = true;
      heading = headingText(line);
      headingSlug = slugHeading(heading);
      headingLine = line.trim();
      i++;
    } else {
      const block = readBlock(lines, i);
      if (block.text !== '') {
        items.push({ heading, headingSlug, headingLine, text: block.text });
        bare = false;
      }
      i = block.end;
    }
  }
  endHeading();
  return items;
}

// Chinese and Japanese put no space between words, so their headings cannot be counted.
export function readsAsRule(heading: string): boolean {
  return hasCjk(heading) || heading.split(/\s+/).length >= MIN_RULE_WORDS;
}

function isBlank(line: string): boolean {
  return line.trim() === '';
}

function isIndented(line: string): boolean {
  return line.startsWith(' ') || line.startsWith('\t');
}

/** A heading line's text, or null for any other line. */
export function markdownHeading(line: string): string | null {
  return HEADING.test(line) ? headingText(line) : null;
}

function headingText(line: string): string {
  // A closing run of '#' counts only after a space, so `## C#` keeps its name.
  return line
    .replace(HEADING, '')
    .trim()
    .replace(/(?:^|\s+)#+$/, '')
    .trim();
}

// Rules are tested first so `- - -` is a rule, not a bullet.
function startsBlock(line: string): boolean {
  return RULE.test(line) || HEADING.test(line) || BULLET.test(line);
}

/** The backtick or tilde run a line opens a fence with, or null. */
export function fenceOf(line: string): string | null {
  const match = FENCE.exec(line);
  return match === null ? null : (match[1] ?? match[2] ?? null);
}

export function closesFence(line: string, fence: string): boolean {
  const trimmed = line.trim();
  return trimmed.length >= fence.length && trimmed.replaceAll(fence[0], '') === '';
}

// An unclosed fence runs to the end of the file.
function skipFence(lines: readonly string[], start: number, fence: string): number {
  for (let i = start + 1; i < lines.length; i++) {
    if (closesFence(lines[i], fence)) return i + 1;
  }
  return lines.length;
}

// A line opening a fence carries its whole body with it, so body lines never start a heading or
// bullet.
function afterLine(lines: readonly string[], i: number): number {
  const fence = fenceOf(lines[i]);
  return fence === null ? i + 1 : skipFence(lines, i, fence);
}

// Where a bullet resumes after blank lines: the next line when it is indented, else -1.
function resumeAfterBlank(lines: readonly string[], i: number): number {
  let next = i;
  while (next < lines.length && isBlank(lines[next])) next++;
  return next < lines.length && isIndented(lines[next]) ? next : -1;
}

// A bullet spans blank lines between indented lines; a paragraph ends at the first blank line.
function blockEnd(lines: readonly string[], start: number, isBullet: boolean): number {
  let i = start + 1;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      const resume = isBullet ? resumeAfterBlank(lines, i) : -1;
      if (resume < 0) return i;
      i = resume;
    } else if (!isIndented(line) && startsBlock(line)) {
      return i;
    } else {
      i = afterLine(lines, i);
    }
  }
  return lines.length;
}

function readBlock(lines: readonly string[], start: number): Block {
  const fence = fenceOf(lines[start]);
  if (fence !== null) {
    const end = skipFence(lines, start, fence);
    return { end, text: lines.slice(start, end).join('\n').trim() };
  }
  const isBullet = BULLET.test(lines[start]);
  const end = blockEnd(lines, start, isBullet);
  const body = lines.slice(start, end);
  if (!isBullet) return { end, text: body.join('\n').trim() };
  body[0] = body[0].replace(BULLET, '');
  return {
    end,
    text: body
      .map((l) => l.trimEnd())
      .join('\n')
      .trim(),
  };
}
