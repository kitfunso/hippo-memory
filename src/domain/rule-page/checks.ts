// The checks of the rule page: which lines have one, what the writer call asks, and how its answer
// is proved on its own two examples. Pure: the caller gives the call and the save.

import { parseCheckForms, type CheckForm } from '../../base/guards/check-form.js';
import { runChecks } from '../../base/guards/check-runner.js';
import type { TurnFile, TurnWork } from '../../base/guards/turn-work.js';
import {
  isJsonNumber,
  isJsonObject,
  isJsonString,
  textsIn,
  type JsonObject,
  type JsonValue,
} from '../../base/util/json.js';
import { errorMessage } from '../../base/util/log.js';
import { blockHash } from '../../base/util/token-text.js';
import { untypedKinds } from '../../base/util/typed-words.js';
import { CHECK_GUIDE } from './check-guide.js';
import { pageLine, type Line, type Note, type RulePage } from './page.js';

// 30 lines took 257 s, and a call ends after 7 minutes.
const LINES_PER_CALL = 15;
const QUOTES_IN_ROW = 5;
// A page at its full size holds about this many lines.
const PAGE_LINES = 100;
const CALL_TOKENS = { in: 2_500, inPerLine: 60, outPerLine: 1_700 };

export interface RuleCheck {
  /** The same for as long as the newest note behind the line is. */
  readonly id: string;
  /** The number of its line on the page. */
  readonly n: number;
  readonly rule: string;
  /** The user's own words, from that note. */
  readonly words: string;
  readonly forms: readonly CheckForm[];
  /** Time of that note. */
  readonly since: string;
}

/** The notes behind a line, oldest first. */
const notesOf = (line: Line, notes: readonly Note[]): Note[] =>
  notes
    .filter((note) => line.from.includes(note.id))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || 0);

/** The checks of `lines`. A damaged form is no check, and so is a line that may not print. */
export function checksOf(page: RulePage, lines: readonly Line[]): RuleCheck[] {
  return lines.flatMap((line) => {
    const forms = parseCheckForms(line.check);
    const note = notesOf(line, page.notes).at(-1);
    const rule = pageLine(line.text);
    if (forms === null || note === undefined || rule === null) return [];
    const id = `check-${blockHash(`${note.at}\n${note.quote}`)}`;
    return [{ id, n: line.n, rule, words: note.quote, forms, since: note.at }];
  });
}

const mapLines = (page: RulePage, change: (line: Line) => Line): RulePage =>
  page.page === null
    ? page
    : { ...page, page: { ...page.page, lines: page.page.lines.map(change) } };

/** The page with the answer of each line that a build left the same: text and newest note. */
function carried(before: RulePage | null, page: RulePage): RulePage {
  const key = (line: Line, notes: readonly Note[]): string =>
    JSON.stringify([line.text, notesOf(line, notes).at(-1)?.id]);
  const had = new Map(
    (before?.page?.lines ?? []).flatMap((line) =>
      line.check === undefined ? [] : [[key(line, before!.notes), line.check] as const],
    ),
  );
  return mapLines(page, (line) => {
    const check = had.get(key(line, page.notes));
    return line.check !== undefined || check === undefined ? line : { ...line, check };
  });
}

/** The lines with no answer yet. A line with no note behind it has no words to ask with. */
const unasked = (page: RulePage): Line[] =>
  (page.page?.lines ?? []).filter(
    (line) => line.check === undefined && notesOf(line, page.notes).length > 0,
  );

function row(line: Line, notes: readonly Note[], i: number): string {
  const behind = notesOf(line, notes).slice(-QUOTES_IN_ROW);
  const quotes = [...new Set(behind.map((note) => `"${note.quote}"`))].join(' and ');
  const applies = behind.at(-1)?.applies ?? 'always';
  return `[${i + 1}] ${line.text} (applies: ${applies}; the user's words: ${quotes})`;
}

const promptFor = (rows: readonly string[]): string =>
  `You write small text checks for the standing rules of one user. Answer with JSON only.

Below are the rules on the rule page of one user, each with the words that the user typed. A coding agent works for \
this user. Write a check for each rule that a check can hold.

${CHECK_GUIDE}

The rules:
${rows.join('\n')}

Answer with JSON only, one row for each rule, in order: \
[{"n": 1, "keeps": [{...}, {...}, {...}, {...}], "breaks": [{...}, {...}, {...}], \
"check": {...} or [{...}, {...}]}, \
{"n": 2, "check": null}]`;

const textsOf = (value: JsonValue | undefined): string[] =>
  Array.isArray(value) ? value.filter(isJsonString) : [];

function fileOf(value: JsonValue): TurnFile[] {
  if (!isJsonObject(value) || !isJsonString(value.path) || !isJsonString(value.text)) return [];
  const { path, text } = value;
  return [{ path, status: 'A', added: text.split('\n'), removed: [], before: null, after: text }];
}

/** An example turn as the model writes one; null for anything else. */
function exampleWork(example: JsonValue | undefined): TurnWork | null {
  if (!isJsonObject(example)) return null;
  return {
    user: isJsonString(example.user) ? example.user : '',
    reply: isJsonString(example.reply) ? example.reply : '',
    commands: textsOf(example.commands),
    commits: textsOf(example.commits),
    files: Array.isArray(example.files) ? example.files.flatMap(fileOf) : [],
  };
}

/** The example turns of one side, one or a list; null when one of them is no turn. */
function examplesOf(value: JsonValue | undefined): readonly TurnWork[] | null {
  const works = Array.isArray(value) ? value.map(exampleWork) : [exampleWork(value)];
  return works.length > 0 && works.every((work) => work !== null) ? works : null;
}

/** A check cut on an example gets one more run: a busy machine can cut a sound one. */
function verdict(forms: readonly CheckForm[], work: TurnWork) {
  const run = () => runChecks([{ forms }], work)[0]?.kind;
  const first = run();
  return first === 'failed' ? run() : first;
}

const OPTIONAL_PART = /\((?:\?<?[:=!])?[^()]*\)[?*]/g;

/** A pattern as the plain text it stands for, so that an address in it reads as one. */
const patternText = (pattern: string): string =>
  pattern
    .replace(OPTIONAL_PART, '')
    .replace(/\\[bdsw]/gi, ' ')
    .replace(/\\(.)/g, '$1')
    .replace(/[[\]?+]/g, '')
    .replace(/[|(){}^$*<>!=,]/g, ' ');

/** True for a check that holds an address or a home folder. Claude Code tells the model both, and a
 * build masks the ones the user typed. Other words stay: a good check names tools, ports, folders. */
function holdsPrivate(check: JsonValue | undefined): boolean {
  const text = textsIn(JSON.stringify(check)).map(patternText).join('\n');
  const kinds = untypedKinds(text, '');
  return kinds.has('address') || kinds.has('home');
}

/** What one answer row stores: its form when its own examples bear it out, else null. It may miss
 * one of its breaks, which costs a question, and match none of its keeps. Undefined when the time
 * ran out before a run, so that the next build asks again. */
function storedCheck(answer: JsonObject): JsonValue | undefined {
  const forms = parseCheckForms(answer.check);
  const breaks = examplesOf(answer.breaks);
  const keeps = examplesOf(answer.keeps);
  if (forms === null || breaks === null || keeps === null) return null;
  if (holdsPrivate(answer.check)) return null;
  const broken = breaks.map((work) => verdict(forms, work));
  const kept = keeps.map((work) => verdict(forms, work));
  if ([...broken, ...kept].includes('not-run')) return undefined;
  const isSound = !broken.includes('failed') && kept.every((kind) => kind === 'clean');
  return isSound && broken.includes('hit') ? (answer.check ?? null) : null;
}

/** `page` with the answers of one call; a line with no row stays unasked. */
function withAnswers(page: RulePage, batch: readonly Line[], rows: readonly JsonValue[]): RulePage {
  const answers = new Map<number, JsonValue | undefined>();
  for (const answer of rows) {
    if (!isJsonObject(answer) || !isJsonNumber(answer.n)) continue;
    const line = batch[answer.n - 1];
    if (line !== undefined && !answers.get(line.n)) answers.set(line.n, storedCheck(answer));
  }
  return mapLines(page, (line) => {
    const check = answers.get(line.n);
    return check === undefined ? line : { ...line, check };
  });
}

export interface CheckWriter {
  /** The page as it was before this build. */
  readonly before: RulePage | null;
  /** The page with its final lines. */
  readonly page: RulePage;
  /** The rows of one writer call; undefined when the call failed. */
  readonly send: (prompt: string) => Promise<readonly JsonValue[] | undefined>;
  readonly save: (page: RulePage) => void | Promise<void>;
  readonly say: (line: string) => void;
}

/** Saves the page with the answers it keeps, then asks for the rest. Nothing after the first save
 * stops the build: a check never costs the user the page. */
export async function writeChecks({
  before,
  page,
  send,
  save,
  say,
}: CheckWriter): Promise<RulePage> {
  let written = carried(before, page);
  await save(written);
  const open = unasked(written);
  if (open.length === 0) return written;
  try {
    for (let i = 0; i < open.length; i += LINES_PER_CALL) {
      const batch = open.slice(i, i + LINES_PER_CALL);
      const rows = await send(promptFor(batch.map((line, j) => row(line, written.notes, j))));
      if (rows === undefined) break;
      written = withAnswers(written, batch, rows);
      await save(written);
    }
    const left = unasked(written).length;
    if (left > 0) {
      const rules = left === 1 ? 'rule' : 'rules';
      say(`No check was written for ${left} ${rules}. The next build asks again.`);
    }
  } catch (err) {
    say(`The checks were not all saved: ${errorMessage(err)}. The next build asks again.`);
  }
  return written;
}

/** About what the writer's calls of a build take. A join can change any line up to a full page. */
export function checkCallSize(page: RulePage, joins: boolean, notes: number) {
  const answered = (page.page?.lines ?? []).filter((line) => line.check !== undefined).length;
  const lines = joins ? Math.max(1, Math.min(notes, PAGE_LINES) - answered) : unasked(page).length;
  const calls = Math.ceil(lines / LINES_PER_CALL);
  return {
    calls,
    tokensIn: calls * CALL_TOKENS.in + lines * CALL_TOKENS.inPerLine,
    tokensOut: lines * CALL_TOKENS.outPerLine,
  };
}
