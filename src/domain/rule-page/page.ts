// The rule page: one page of the user's own rules, made from the messages they typed. Pure: no clock,
// no file and no model call.

import { classifyOriginProject, type ProjectRef } from '../../base/scope/project-identity.js';
import {
  tryParseJsonList,
  isJsonNumber,
  isJsonObject,
  isJsonString,
  type JsonValue,
} from '../../base/util/json.js';
import { truncateCodePointSafe } from '../../base/util/code-point-cut.js';
import { sanitizeLogMessage } from '../../base/util/log.js';
import { duplicateKey } from '../../base/util/same-text.js';
import { redactSecretsStrict } from '../../base/util/secret-detect.js';
import { CJK_LETTERS } from '../../base/util/tokenize.js';
import { DATE_PREFIX_CHARS, estimateTokens } from '../../base/util/token-text.js';
import { detectInstruction } from '../trust/instruction-detect.js';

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
  /** A note id is never used again. */
  readonly nextId: number;
  readonly notes: readonly Note[];
  /** null until the first join; `joinedTo` is `readTo` at that join. */
  readonly page: null | {
    readonly builtAt: string;
    readonly joinedTo: string | null;
    readonly lines: readonly Line[];
  };
  readonly dropped: readonly { readonly text: string; readonly at: string }[];
}

const PART_CHARS = 45_000;
const MESSAGE_CHARS = 3_000;
const LINE_CHARS = 300;
const SESSION_CHARS = 6;
// A CJK letter counts twice, so three of them prove a quote and five Latin letters do not.
const QUOTE_WEIGHT = 6;
const CJK = new RegExp(`[${CJK_LETTERS}]`, 'gu');

export const READ_SYSTEM = 'You read carefully and miss nothing. Answer with JSON only.';
export const JOIN_SYSTEM = 'You are a careful editor. Answer with JSON only.';

const day = (at: string): string => at.slice(0, DATE_PREFIX_CHARS);
const letters = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
const byTime = <T extends { readonly at: string }>(rows: readonly T[]): T[] =>
  [...rows].sort((a, b) => a.at.localeCompare(b.at));
const item = (m: Message): string =>
  `[${day(m.at)} ${m.session.slice(0, SESSION_CHARS)}] ${m.text}`;

/** One printed line of the page, or null for a text that must not print. */
function pageLine(text: string): string | null {
  const line = truncateCodePointSafe(sanitizeLogMessage(duplicateKey(text)), LINE_CHARS).trim();
  return line !== '' && !detectInstruction(line).flagged ? line : null;
}

/** The messages as the model gets them, oldest first, in parts. Two messages of one time share a
 * part, because `readTo` could not tell them apart. */
export function partsOf(messages: readonly Message[]): Message[][] {
  const times = new Map<string, Message[]>();
  for (const m of byTime(messages)) {
    // Masked before the cut, which could else leave half a secret that no pattern knows.
    const sent = { ...m, text: redactSecretsStrict(m.text).slice(0, MESSAGE_CHARS) };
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

/** The note that one answer item gives, or null when its quote is in no message of the part. */
function noteOf(entry: JsonValue, part: readonly Message[]): Omit<Note, 'id'> | null {
  if (!isJsonObject(entry)) return null;
  const { rule, applies, quote } = entry;
  if (!isJsonString(rule) || !isJsonString(applies) || !isJsonString(quote)) return null;
  const fields = {
    rule: duplicateKey(rule),
    applies: duplicateKey(applies),
    quote: duplicateKey(quote),
  };
  const flagged = Object.values(fields).some((f) => detectInstruction(f).flagged);
  if (fields.rule === '' || flagged) return null;
  const wanted = letters(fields.quote);
  if (wanted.length + (wanted.match(CJK)?.length ?? 0) < QUOTE_WEIGHT) return null;
  const held = part.filter((m) => letters(m.text).includes(wanted));
  if (held.length === 0) return null;
  const { project } = held[0];
  return {
    ...fields,
    at: byTime(held)[held.length - 1].at,
    project: held.every((m) => m.project === project) ? project : null,
  };
}

/** The notes of one read answer, numbered from `nextId`; undefined when it holds no JSON list. */
export function parseNotes(
  answer: string,
  part: readonly Message[],
  nextId: number,
): Note[] | undefined {
  return tryParseJsonList(answer)
    ?.map((entry) => noteOf(entry, part))
    .filter((note) => note !== null)
    .map((note, i) => ({ id: nextId + i, ...note }));
}

function joinItem(note: Note, i: number): string {
  const where = note.project === null ? '' : `; said in: ${note.project}`;
  return `[${i + 1}] ${day(note.at)} ${note.rule} (applies: ${note.applies}${where}; \
the user's words: "${note.quote}")`;
}

export function joinPrompt(notes: readonly Note[], dropped: RulePage['dropped']): string {
  const dated = byTime(notes);
  const removed = dropped.map((d) => `- [${day(d.at)}] ${d.text}`).join('\n');
  const block =
    removed === ''
      ? ''
      : `
The user took these lines off the page. Leave them out, unless a note with a later date states the rule again:
${removed}`;
  return `Below are ${notes.length} notes about how one user wants agents to work, collected from \
${day(dated[0]?.at ?? '')} to ${day(dated.at(-1)?.at ?? '')}, each with a date. Many say the same thing, \
some are parts of one rule, some contradict each other, some were for one job that is over, and some are not \
rules at all.
Write the user's one page of standing rules, for an agent that starts any new task:
- Join notes that are parts of one rule or say the same thing.
- When two notes contradict, keep the newest and drop the old one.
- Drop one-job orders, facts, pasted text and anything that is not a rule.
- Order by how much harm it does when an agent breaks the rule and how often it applies, most important first.
- Each rule: one short line. Name the project or kind of task when the rule holds only there.${block}

${dated.map(joinItem).join('\n\n')}

Set "project" only when the rule makes sense only in the project where the user said it. \
Use the name after "said in". In every other case use null.

Answer with JSON only: [{"rule": "...", "from": [note numbers], "project": "name" or null}]`;
}

/** The line that one join item gives, with the notes it cites; null when it is not a line. */
function lineOf(
  entry: JsonValue,
  dated: readonly Note[],
): { line: Omit<Line, 'n'>; cited: Note[] } | null {
  if (!isJsonObject(entry) || !isJsonString(entry.rule) || !Array.isArray(entry.from)) return null;
  const cited = entry.from.filter(isJsonNumber).flatMap((i) => dated[i - 1] ?? []);
  const text = pageLine(entry.rule);
  if (text === null || cited.length === 0) return null;
  const named = isJsonString(entry.project) ? entry.project : null;
  const project = cited.every((note) => note.project === named) ? named : null;
  return { line: { text, project, from: cited.map((note) => note.id) }, cited };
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
  const found = list.map((entry) => lineOf(entry, dated)).filter((l) => l !== null);
  if (found.length === 0 && list.length > 0) return undefined;
  const stays = found.filter(({ line, cited }) =>
    dropped.every(
      (d) => letters(d.text) !== letters(line.text) || cited.some((note) => note.at > d.at),
    ),
  );
  return stays.map(({ line }, i) => ({ n: i + 1, ...line }));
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
