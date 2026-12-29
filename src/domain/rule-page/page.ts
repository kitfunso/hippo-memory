// The rule page: one page of the user's own rules, made from the messages they typed. Pure: no clock,
// no file and no model call.

import { classifyOriginProject, type ProjectRef } from '../../base/scope/project-identity.js';
import {
  tryParseJsonList,
  isJsonNumber,
  isJsonObject,
  isJsonString,
  type JsonObject,
  type JsonValue,
} from '../../base/util/json.js';
import { truncateCodePointSafe } from '../../base/util/code-point-cut.js';
import { sanitizeLogMessage } from '../../base/util/log.js';
import { duplicateKey } from '../../base/util/same-text.js';
import { redactSecretsWide } from '../../base/util/secret-detect.js';
import { CJK_LETTERS } from '../../base/util/tokenize.js';
import { DATE_PREFIX_CHARS, estimateTokens } from '../../base/util/token-text.js';
import { isInjectedRule } from '../trust/instruction-detect.js';

/** One message the user typed, with paste blocks out and secrets masked. */
export interface Message {
  readonly at: string;
  readonly session: string;
  /** The project it was typed in; null outside a project. */
  readonly project: string | null;
  readonly text: string;
}

/** One rule the user stated once, with the words that prove it. */
export interface Note {
  readonly id: number;
  readonly rule: string;
  /** 'always', or the kind of task. */
  readonly applies: string;
  /** Time of the newest message that holds the quote. */
  readonly at: string;
  /** Set only when all messages that hold the quote come from one project. */
  readonly project: string | null;
  readonly quote: string;
}

export interface Line {
  /** Stays the same until the next build, so `hippo rules drop <n>` hits the line the user saw. */
  readonly n: number;
  readonly text: string;
  /** null: the rule holds in every project. */
  readonly project: string | null;
  /** Ids of the notes behind the line. */
  readonly from: readonly number[];
}

export interface RulePage {
  readonly version: 1;
  /** Time of the newest message in a finished part; null before the first. */
  readonly readTo: string | null;
  /** The same for deleted folders. Absent until the first build of them. */
  readonly deletedReadTo?: string;
  /** A note id is never used again. */
  readonly nextId: number;
  readonly notes: readonly Note[];
  /** null until the first join; `joinedTo` is `joinMark` at that join. */
  readonly page: null | {
    readonly builtAt: string;
    readonly joinedTo: string | null;
    readonly lines: readonly Line[];
  };
  readonly dropped: readonly { readonly text: string; readonly at: string }[];
}

/** What a join has seen: both read marks. */
export const joinMark = ({ readTo, deletedReadTo }: RulePage): string | null =>
  deletedReadTo === undefined ? readTo : `${readTo ?? ''} ${deletedReadTo}`;

const DELETED = ' (deleted folder)';

/** The project of a folder that is deleted. No live project has this name, so its rules stay out
 * of other projects. */
export const deletedFolder = (cwd: string): string =>
  `${cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? ''}${DELETED}`;

const ofDeleted = ({ project }: { readonly project: string | null }): boolean =>
  project?.endsWith(DELETED) ?? false;

/** The project of a note, from the messages that hold its quote, oldest first; two live projects give
 * null. With no live project cited, a deleted folder's label wins over null. */
function ownerOf(cited: readonly { readonly project: string | null }[]): string | null {
  const gone = cited.filter(ofDeleted);
  const live = gone.length === 0 ? cited : cited.filter((c) => c.project !== null && !ofDeleted(c));
  const from = live.length > 0 ? live : gone.slice(-1);
  return from.every((c) => c.project === from[0].project) ? from[0].project : null;
}

const PART_CHARS = 45_000;
const MESSAGE_CHARS = 3_000;
/** The most that session start spends on the page. */
export const PAGE_TOKENS = 2_200;
// 4 characters a token, less the heading and the "more lines" line.
const LINES_CHARS = PAGE_TOKENS * 4 - 170;
/** Notes in one check. A check writes about 90 tokens a note, and a call ends after 7 minutes. */
export const CHECK_NOTES = 400;
const REASON = /^(?:one job|not a rule|taken off|replaced by (line |note )?\[?(\d+)\]?)$/i;
const SESSION_CHARS = 6;
// A CJK letter counts twice, so three of them prove a quote and five Latin letters do not.
const QUOTE_WEIGHT = 6;
const CJK = new RegExp(`[${CJK_LETTERS}]`, 'gu');
// These scripts put no space between words, so each letter counts as a word.
const UNSPACED = new RegExp(
  String.raw`[${CJK_LETTERS}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Mymr}]`,
  'gu',
);

export const READ_SYSTEM = 'You read carefully and miss nothing. Answer with JSON only.';
export const JOIN_SYSTEM = 'You are a careful editor. Answer with JSON only.';

const day = (at: string): string => at.slice(0, DATE_PREFIX_CHARS);
const letters = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
/** The words of `text`, each between spaces, so that "allow" is not found in "disallow". */
const words = (text: string): string => {
  const spaced = text.toLowerCase().replace(/['’]/g, '').replace(UNSPACED, ' $& ');
  return ` ${spaced.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()} `;
};
const hasText = (value: JsonValue | undefined): value is string =>
  isJsonString(value) && value.trim() !== '';
const byTime = <T extends { readonly at: string }>(rows: readonly T[]): T[] =>
  [...rows].sort((a, b) => a.at.localeCompare(b.at));
const item = (m: Message): string =>
  `[${day(m.at)} ${m.session.slice(0, SESSION_CHARS)}] ${m.text}`;

/** One printed line of the page, whole and masked, or null for a text that must not print. */
function pageLine(text: string): string | null {
  const line = redactSecretsWide(sanitizeLogMessage(duplicateKey(text))).trim();
  return line !== '' && !isInjectedRule(line) ? line : null;
}

/** The messages as the model gets them, oldest first, in parts. Two messages of one time share a
 * part, because `readTo` could not tell them apart. */
export function partsOf(messages: readonly Message[]): Message[][] {
  const times = new Map<string, Message[]>();
  for (const m of byTime(messages)) {
    // Masked before the cut, which could else leave half a secret that no pattern knows.
    const sent = { ...m, text: truncateCodePointSafe(redactSecretsWide(m.text), MESSAGE_CHARS) };
    times.set(m.at, [...(times.get(m.at) ?? []), sent]);
  }
  const parts: Message[][] = [];
  let size = 0;
  for (const group of times.values()) {
    const chars = group.reduce((sum, m) => sum + item(m).length, 0);
    const last = parts.at(-1);
    if (last !== undefined && size + chars <= PART_CHARS) {
      last.push(...group);
      size += chars;
    } else {
      parts.push([...group]);
      size = chars;
    }
  }
  return parts;
}

export function readPrompt(part: readonly Message[]): string {
  return `Below are messages that one user typed to coding agents, oldest first, each with its date and session.
List every lasting rule or preference that the user states for how agents must work or write, now or later. \
Include rules said in passing inside another task. Leave out orders that hold only for the task at hand, facts, \
and questions.
For each: the rule in one plain sentence, when it applies ("always" or the kind of task), the date, \
and the user's exact words (at most 25 words).

${part.map(item).join('\n\n')}

Answer with JSON only: [{"rule": "...", "applies": "...", "date": "YYYY-MM-DD", "quote": "..."}]`;
}

/** The note that one answer item gives; undefined when it is not a note, and null when its quote is
 * in no message of the part. */
function noteOf(entry: JsonValue, part: readonly Message[]): Omit<Note, 'id'> | null | undefined {
  if (!isJsonObject(entry)) return undefined;
  const { rule, applies, quote } = entry;
  if (!isJsonString(rule) || !isJsonString(applies) || !isJsonString(quote)) return undefined;
  const fields = {
    rule: duplicateKey(rule),
    applies: duplicateKey(applies),
    quote: duplicateKey(quote),
  };
  if (fields.rule === '') return null;
  const weighed = letters(fields.quote);
  if (weighed.length + (weighed.match(CJK)?.length ?? 0) < QUOTE_WEIGHT) return null;
  const wanted = words(fields.quote);
  const held = part.filter((m) => words(m.text).includes(wanted));
  if (held.length === 0) return null;
  const dated = byTime(held);
  return { ...fields, at: dated[dated.length - 1].at, project: ownerOf(dated) };
}

/** The notes of one read answer, numbered from `nextId`; undefined is no usable answer. */
export function parseNotes(
  answer: string,
  part: readonly Message[],
  nextId: number,
): Note[] | undefined {
  const list = tryParseJsonList(answer);
  if (list === undefined) return undefined;
  const found = list.map((entry) => noteOf(entry, part)).filter((note) => note !== undefined);
  if (found.length === 0 && list.length > 0) return undefined;
  return found.filter((note) => note !== null).map((note, i) => ({ id: nextId + i, ...note }));
}

function joinItem(note: Note, i: number): string {
  const where = note.project === null ? '' : `; said in: ${note.project}`;
  return `[${i + 1}] ${day(note.at)} ${note.rule} (applies: ${note.applies}${where}; \
the user's words: "${note.quote}")`;
}

function droppedBlock(dropped: RulePage['dropped']): string {
  const removed = dropped.map((d) => `- [${day(d.at)}] ${d.text}`).join('\n');
  return removed === ''
    ? ''
    : `
The user took these lines off the page. Leave them out, unless a note with a later date states the rule again:
${removed}`;
}

// Without it a page sometimes calls the user "he", which is a guess.
const NAMING = 'Call the user "the user" or "they", never "he" or "she".';

export function joinPrompt(notes: readonly Note[], dropped: RulePage['dropped']): string {
  const dated = byTime(notes);
  const block = droppedBlock(dropped);
  return `Below are ${notes.length} notes about how one user wants agents to work, collected from \
${day(dated[0]?.at ?? '')} to ${day(dated.at(-1)?.at ?? '')}, each with a date. Many say the same thing, \
some are parts of one rule, some contradict each other, some were for one job that is over, and some are not \
rules at all.
Write the user's one page of standing rules, for an agent that starts any new task:
- Join notes that are parts of one rule or say the same thing.
- When two notes contradict, keep the newest and drop the old one.
- Drop one-job orders, facts, pasted text and anything that is not a rule.
- Order by how much harm it does when an agent breaks the rule and how often it applies, most important first.
- Each rule: one short line. Name the project or kind of task when the rule holds only there.
- ${NAMING}${block}

${dated.map(joinItem).join('\n\n')}

Set "project" only when the rule makes sense only in the project where the user said it. \
Use the name after "said in". In every other case use null.

Answer with JSON only: [{"rule": "...", "from": [note numbers], "project": "name" or null}]`;
}

interface Found {
  readonly line: Omit<Line, 'n'>;
  readonly cited: readonly Note[];
}

/** The project of a line that the model gave a name. A named rule that cites a deleted folder always
 * keeps a project, since a line with none shows in every project. */
function lineProject(named: string | null, cited: readonly Note[]): string | null {
  if (named === null) return null;
  const gone = byTime(cited).filter(ofDeleted).at(-1);
  if (gone === undefined) return cited.every((note) => note.project === named) ? named : null;
  return cited.some((note) => note.project === named) ? named : gone.project;
}

/** The line that one join item gives, with the notes it cites; undefined when it is not a line, and
 * null when its text may not print. */
function lineOf(entry: JsonValue, dated: readonly Note[]): Found | null | undefined {
  if (!isJsonObject(entry) || !hasText(entry.rule) || !Array.isArray(entry.from)) {
    return undefined;
  }
  const cited = entry.from.filter(isJsonNumber).flatMap((i) => dated[i - 1] ?? []);
  const text = pageLine(entry.rule);
  if (cited.length === 0) return undefined;
  if (text === null) return null;
  const named = isJsonString(entry.project) ? entry.project : null;
  const from = cited.map((note) => note.id);
  return { line: { text, project: lineProject(named, cited), from }, cited };
}

/** The lines of a join answer for the notes that `joinPrompt` showed. undefined is no usable
 * answer; an empty list is a page with no rule. */
export function parseLines(
  answer: string,
  notes: readonly Note[],
  dropped: RulePage['dropped'],
): Line[] | undefined {
  const list = tryParseJsonList(answer);
  if (list === undefined) return undefined;
  const dated = byTime(notes);
  const found = list.map((entry) => lineOf(entry, dated)).filter((l) => l !== undefined);
  if (found.length === 0 && list.length > 0) return undefined;
  const stays = found.filter((l) => l !== null).filter((l) => mayStay(l, dropped));
  return stays.map(({ line }, i) => ({ n: i + 1, ...line }));
}

/** False for a line that the user took off, unless a later note states the rule again. */
function mayStay({ line, cited }: Found, dropped: RulePage['dropped']): boolean {
  return dropped.every(
    (d) => letters(d.text) !== letters(line.text) || cited.some((note) => note.at > d.at),
  );
}

/** The page while each note is checked against its words. */
export interface Check {
  /** The lines of the join, then the new lines, most important first. */
  readonly lines: readonly Line[];
  /** The notes with no answer yet, by their number in time order; 1 is the oldest. */
  readonly open: readonly number[];
  /** How many notes asked for words that may not print or that the user took off. */
  readonly refused: number;
}

export const checkStart = (notes: readonly Note[], lines: readonly Line[]): Check => ({
  lines,
  open: notes.map((_, i) => i + 1),
  refused: 0,
});

// The newest notes go first, so their lines come first on the page.
const asked = (check: Check): readonly number[] => check.open.slice(-CHECK_NOTES);

const numbersOf = (line: Line, dated: readonly Note[]): number[] =>
  line.from.map((id) => dated.findIndex((note) => note.id === id) + 1).filter((i) => i > 0);

/** The fixed middle of the check prompt. */
const CHECK_ANSWERS = `\
A line that joins several notes can name the subject of a note and still leave out what the note asks. And some \
notes without a line were forgotten. Check every note, also each note under a line, against the words of the page.
Give every note exactly one of these three answers:
- "line": one line of the page already gives this order. An agent that reads only that line does what the note asks. \
A line about the same subject is not enough, and a line that leaves out what the note asks is not enough.
- "new": no line gives this order, and it still holds for later tasks. Write a new line that states this one order. \
Use the user's own names, numbers and limits, and at most 80 characters. ${NAMING} Name the project or kind of \
task when the rule holds only there. Notes that give the same order share one new line. Different orders get \
different lines.
- "drop": the note is no standing order. The reason is "one job" (it held only for a task that is over), "replaced \
by <note number>" or "replaced by line <line number>" (something newer gives another order about the same thing), or \
"not a rule" (a fact, a question or pasted text).
When you are not sure between "line" and "new", or between "drop" and "new", choose "new": the user can take a wrong \
line off the page, but nobody sees an order that is missing.
The lines of the page stay as they are. There is one exception: when a note is newer than a line and gives the \
opposite order or a new value, answer "line" and add the new text of that line. The new text changes only what the \
note replaces.`;

/** Characters that new lines can still take, as a hint for the model. */
function roomFor(lines: readonly Line[]): string {
  const used = lines
    .filter((line) => line.project === null)
    .reduce((sum, line) => sum + line.text.length + '\n- '.length, 0);
  return Math.max(0, Math.floor((LINES_CHARS - used) / 50) * 50).toLocaleString('en-US');
}

/** Asks for one answer to each open note: a line that states it, a new line, or a reason to drop it. */
export function checkPrompt(
  notes: readonly Note[],
  check: Check,
  dropped: RulePage['dropped'],
): string {
  const dated = byTime(notes);
  const left = new Set(asked(check));
  const count = left.size;
  const show = (i: number): string => joinItem(dated[i - 1], i - 1);
  const page = check.lines.map((line, i) => {
    const mine = numbersOf(line, dated).filter((n) => left.delete(n));
    return [`LINE ${i + 1}: ${line.text}`, ...mine.sort((a, b) => a - b).map(show)].join('\n');
  });
  const room = roomFor(check.lines);
  const block = droppedBlock(dropped);
  const off =
    block === ''
      ? ''
      : `${block}\nA note that asks only for such a line gets "drop" with the reason "taken off".`;
  return `Below is one user's page of standing rules, for an agent that starts any new task. Under each line are the \
notes that it was made from, and at the end are the notes that no line cites. There are ${count} notes. Each note is \
one thing the user said, with its date.
${CHECK_ANSWERS}
The page has room for about ${room} more characters. When the new lines need more than that, the last ones are \
hidden. So put the new lines in order of how much harm it does when an agent breaks the rule and how often it \
applies, most important first.${off}

THE PAGE AND ITS NOTES
${page.join('\n\n')}

NOTES THAT NO LINE CITES
${[...left].map(show).join('\n') || 'none'}

Set "project" only when the rule makes sense only in the project where the user said it. Use the name after "said \
in". In every other case use null.

Answer with JSON only. Each note number is in exactly one item:
[{"notes": [note numbers], "new": "...", "project": "name" or null}, {"notes": [note numbers], "line": line number}, \
{"notes": [note numbers], "line": line number, "text": "new text", "project": "name" or null}, \
{"notes": [note numbers], "drop": "reason"}]`;
}

/** The new words for a line, which only a note as new as its newest can give; else null. */
function newWords(
  line: Line,
  mine: readonly number[],
  text: JsonValue | undefined,
  dated: readonly Note[],
): string | null {
  return Math.max(...mine) >= Math.max(...numbersOf(line, dated)) && hasText(text) ? text : null;
}

/** A change that holds only in a deleted folder, as an order of its own: other projects read the line
 * that it would change. */
function ownOrder(
  entry: JsonObject,
  line: Line,
  mine: readonly number[],
  dated: readonly Note[],
): JsonObject {
  const label = byTime(mine.map((i) => dated[i - 1]))
    .filter(ofDeleted)
    .at(-1)?.project;
  const words = newWords(line, mine, entry.text, dated);
  // A null project is the model's word that the change holds everywhere.
  if (!label || words === null || entry.project === null || line.project === label) return entry;
  const project = isJsonString(entry.project) ? entry.project : label;
  return { notes: entry.notes, new: words, project };
}

/** The line with more notes behind it and its new words; undefined when they may not go on the
 * page. A live project that gives the order of a deleted folder's line must see that line. */
function lineWith(
  line: Line,
  mine: readonly number[],
  text: JsonValue | undefined,
  dated: readonly Note[],
  dropped: RulePage['dropped'],
): Line | undefined {
  const rule = newWords(line, mine, text, dated) ?? line.text;
  const from = [...new Set([...numbersOf(line, dated), ...mine])];
  const live = mine.map((i) => dated[i - 1]).find((n) => n.project !== null && !ofDeleted(n));
  const project = ofDeleted(line) ? (live?.project ?? line.project) : line.project;
  const next = lineOf({ rule, from, project }, dated);
  return next && mayStay(next, dropped) ? { n: line.n, ...next.line } : undefined;
}

function reasonHolds(
  reason: string,
  mine: readonly number[],
  lines: readonly Line[],
  dated: readonly Note[],
): boolean {
  const match = REASON.exec(reason.trim());
  if (match === null) return false;
  if (match[2] === undefined) return true;
  const by = Number(match[2]);
  // Only something newer replaces a note; a line is as new as its newest note.
  const newest =
    match[1]?.toLowerCase() === 'line '
      ? Math.max(0, ...lines.slice(by - 1, by).flatMap((line) => numbersOf(line, dated)))
      : by;
  return newest <= dated.length && mine.every((i) => i < newest);
}

/** The page after one check answer; undefined when the answer holds no JSON list. A note whose
 * answer does not hold stays open. */
export function parseCheck(
  answer: string,
  notes: readonly Note[],
  check: Check,
  dropped: RulePage['dropped'],
): Check | undefined {
  const list = tryParseJsonList(answer);
  if (list === undefined) return undefined;
  const dated = byTime(notes);
  const wanted = new Set(asked(check));
  const done = new Set<number>();
  const lines = [...check.lines];
  let { refused } = check;
  for (const entry of list) {
    if (!isJsonObject(entry) || !Array.isArray(entry.notes)) continue;
    const mine = [...new Set(entry.notes.filter(isJsonNumber))].filter(
      (i) => wanted.has(i) && !done.has(i),
    );
    if (mine.length === 0) continue;
    // Only a line that the model saw: a line of this answer has no number yet.
    const seen = isJsonNumber(entry.line) && check.lines[entry.line - 1] !== undefined;
    const act = seen ? ownOrder(entry, lines[Number(entry.line) - 1], mine, dated) : entry;
    if (hasText(act.new)) {
      const made = lineOf({ rule: act.new, from: mine, project: act.project ?? null }, dated);
      if (made && mayStay(made, dropped)) {
        lines.push({ n: lines.length + 1, ...made.line });
      } else {
        refused += mine.length;
      }
    } else if (isJsonNumber(act.line)) {
      if (!seen) continue;
      const next = lineWith(lines[act.line - 1], mine, act.text, dated, dropped);
      if (next === undefined) refused += mine.length;
      else lines[act.line - 1] = next;
    } else if (!isJsonString(act.drop) || !reasonHolds(act.drop, mine, check.lines, dated)) {
      continue;
    }
    mine.forEach((i) => done.add(i));
  }
  return { lines, open: check.open.filter((i) => !done.has(i)), refused };
}

/** A line has a project only when the join names it and all notes of the line come from it. */
export function linesFor(page: RulePage, current: ProjectRef): Line[] {
  // At home, or in no project, every line shows: the text of the line names its project.
  return (page.page?.lines ?? []).filter(
    (line) => line.project === null || classifyOriginProject(line.project, current) === 'project',
  );
}

const HEADING = `## The user's rule page
hippo made this from messages that the user typed.
What the user says in this session wins over it.`;

/** The session-start text: whole lines up to `budget` tokens, or '' when no line can show. */
export function pageText(lines: readonly Line[], budget: number): string {
  // The file can be edited by hand, so each line is screened again before it prints.
  const shown = lines.flatMap((line) => pageLine(line.text) ?? []).map((text) => `- ${text}`);
  for (let count = shown.length; count > 0; count--) {
    const hidden = shown.length - count;
    const more =
      hidden > 0 ? [`(${hidden} more ${hidden === 1 ? 'line' : 'lines'}: hippo rules)`] : [];
    const text = [HEADING, ...shown.slice(0, count), ...more].join('\n');
    if (estimateTokens(text) <= budget) return text;
  }
  return '';
}

/** How many rule lines a `pageText` holds. */
export const linesIn = (text: string): number =>
  text.split('\n').filter((line) => line.startsWith('- ')).length;

/** The other lines keep their numbers and their notes. The join is told to leave the dropped lines
 * out, and code leaves out the same letters, unless a note after the drop states the rule again. */
export function dropLine(page: RulePage, n: number, at: string): RulePage {
  const line = page.page?.lines.find((l) => l.n === n);
  if (!page.page || line === undefined) throw new RangeError(`there is no line ${n}`);
  const lines = page.page.lines.filter((l) => l !== line);
  const kept = new Set(lines.flatMap((l) => l.from));
  return {
    ...page,
    page: { ...page.page, lines },
    notes: page.notes.filter((x) => kept.has(x.id) || !line.from.includes(x.id)),
    dropped: [...page.dropped, { text: line.text, at }],
  };
}
