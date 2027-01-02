// The fixed form of a rule check: the parser and what each field means. Pure: no file, no clock and no
// limit; check-runner.ts holds the limit.
import { isJsonObject, isJsonString, type JsonObject, type JsonValue } from '../util/json.js';
import { words } from '../util/typed-words.js';
import type { TurnWork } from './turn-work.js';

const KINDS = [
  'reply',
  'commands',
  'global_commands',
  'title',
  'commits',
  'lines',
  'file',
] as const;
export type CheckKind = (typeof KINDS)[number];
/** A condition can also look at what the user typed in the turn. */
const CONDITION_KINDS = [...KINDS, 'user'] as const;
export type ConditionKind = (typeof CONDITION_KINDS)[number];

export interface CheckCondition {
  readonly in: readonly ConditionKind[];
  readonly path?: string;
  readonly find: readonly string[];
  readonly order?: 'before' | 'after';
}

export interface CheckForm {
  readonly in: readonly CheckKind[];
  readonly path?: string;
  readonly not_path?: string;
  readonly find: readonly string[];
  readonly but_not?: readonly string[];
  readonly when?: readonly CheckCondition[];
  readonly unless?: readonly CheckCondition[];
}

export interface CheckHit {
  readonly text: string;
  readonly file?: string;
}

const MAX_FORMS = 3;
const MAX_PATTERNS = 20;
const MAX_PATTERN_CHARS = 600;
const SHOWN_CHARS = 200;

const onlyKeys = (fields: JsonObject, known: readonly string[]): boolean =>
  Object.keys(fields).every((key) => known.includes(key));

const listed = (value: JsonValue): readonly JsonValue[] => (Array.isArray(value) ? value : [value]);

function compiles(pattern: string): boolean {
  try {
    new RegExp(pattern, 'i');
    return true;
  } catch {
    return false;
  }
}

const isPattern = (value: JsonValue): value is string =>
  isJsonString(value) && value !== '' && value.length <= MAX_PATTERN_CHARS && compiles(value);

function patternsOf(value: JsonValue | undefined): readonly string[] | null {
  if (value === undefined) return null;
  const list = listed(value);
  return list.length > 0 && list.every(isPattern) ? list : null;
}

function kindsOf<K extends ConditionKind>(
  value: JsonValue | undefined,
  known: readonly K[],
): readonly K[] | null {
  if (value === undefined) return null;
  const list = listed(value);
  const kinds = list
    .map((one) => known.find((kind) => kind === one))
    .filter((kind) => kind !== undefined);
  return kinds.length > 0 && kinds.length === list.length ? kinds : null;
}

/** The optional pattern fields of `fields`; null when one of them is not a pattern. */
function optional(fields: JsonObject, keys: readonly ('path' | 'not_path')[]) {
  const given = keys.filter((key) => fields[key] !== undefined);
  const found = given.map((key) => [key, fields[key]] as const);
  if (!found.every((pair): pair is readonly ['path' | 'not_path', string] => isPattern(pair[1]))) {
    return null;
  }
  return Object.fromEntries(found) satisfies Partial<Pick<CheckForm, 'path' | 'not_path'>>;
}

function conditionOf(value: JsonValue): CheckCondition | null {
  if (!isJsonObject(value) || !onlyKeys(value, ['in', 'path', 'find', 'order'])) return null;
  const kinds = kindsOf(value.in, CONDITION_KINDS);
  const find = patternsOf(value.find);
  const paths = optional(value, ['path']);
  const order = (['before', 'after'] as const).find((one) => one === value.order);
  if (kinds === null || find === null || paths === null) return null;
  if (value.order !== undefined && order === undefined) return null;
  return { in: kinds, find, ...paths, ...(order !== undefined && { order }) };
}

function conditionsOf(value: JsonValue): readonly CheckCondition[] | null {
  if (!Array.isArray(value)) return null;
  const found = value.map(conditionOf);
  return found.every((c) => c !== null) ? found : null;
}

const FORM_KEYS = ['in', 'path', 'not_path', 'find', 'but_not', 'when', 'unless'];

function formOf(value: JsonValue): CheckForm | null {
  if (!isJsonObject(value) || !onlyKeys(value, FORM_KEYS)) return null;
  const kinds = kindsOf(value.in, KINDS);
  const find = patternsOf(value.find);
  const paths = optional(value, ['path', 'not_path']);
  const butNot = value.but_not === undefined ? undefined : patternsOf(value.but_not);
  const when = value.when === undefined ? undefined : conditionsOf(value.when);
  const unless = value.unless === undefined ? undefined : conditionsOf(value.unless);
  if (kinds === null || find === null || paths === null) return null;
  if (butNot === null || when === null || unless === null) return null;
  return {
    in: kinds,
    find,
    ...paths,
    ...(butNot !== undefined && { but_not: butNot }),
    ...(when !== undefined && { when }),
    ...(unless !== undefined && { unless }),
  };
}

const conditionPatterns = (c: CheckCondition): number =>
  c.find.length + (c.path === undefined ? 0 : 1);

function formPatterns(form: CheckForm): number {
  const inner = [...(form.when ?? []), ...(form.unless ?? [])];
  const own = form.find.length + (form.but_not?.length ?? 0);
  const paths = (form.path === undefined ? 0 : 1) + (form.not_path === undefined ? 0 : 1);
  return own + paths + inner.reduce((sum, one) => sum + conditionPatterns(one), 0);
}

/** The forms of one rule, one or a list; null for anything that is not wholly in the form. */
export function parseCheckForms(value: JsonValue | undefined): readonly CheckForm[] | null {
  if (value === undefined) return null;
  const list = listed(value);
  if (list.length === 0 || list.length > MAX_FORMS) return null;
  const forms = list.map(formOf);
  if (!forms.every((f) => f !== null)) return null;
  const patterns = forms.reduce((sum, form) => sum + formPatterns(form), 0);
  return patterns <= MAX_PATTERNS ? forms : null;
}

/** One piece a pattern runs over; `at` is the place of a command among all the turn's commands. */
interface Piece {
  readonly text: string;
  readonly at?: number;
  readonly file?: string;
  /** The lines of its own that the piece holds: itself, or what the turn added to the whole file. */
  readonly own?: readonly string[];
  /** The lines that the turn added to its file. */
  readonly added?: readonly string[];
}

interface FileTexts {
  readonly path: string;
  readonly whole: string;
  readonly added: readonly string[];
}

/** The work of a turn, cut once into what the kinds read. */
export interface TurnTexts {
  readonly reply: readonly Piece[];
  readonly commands: readonly Piece[];
  readonly global_commands: readonly Piece[];
  readonly title: readonly Piece[];
  readonly commits: readonly Piece[];
  readonly files: readonly FileTexts[];
  /** The clauses of the user's message, without those that forbid something. */
  readonly user: readonly Piece[];
  /** The whole message, as `words` gives it. */
  readonly typed: string;
}

// A quoted word or phrase, in the quote marks of several languages; an apostrophe opens none.
const QUOTED = new RegExp(
  [
    /"[^"\n]*"/,
    /[\u201c\u201e][^\u201c\u201d\n]*[\u201c\u201d]/,
    /\u00ab[^\u00bb\n]*\u00bb/,
    /\u300c[^\u300d\n]*\u300d/,
    /(?<![\w\u2019'])['\u2018][^'\u2018\u2019\n]+['\u2019](?!\w)/,
  ]
    .map((one) => one.source)
    .join('|'),
  'g',
);

/** Sentences and lines, without code, quoted words and quoted lines. */
function prose(text: string): Piece[] {
  return text
    .replace(/```[\s\S]*?(```|$)/g, '\n')
    .replace(/^\s*>.*$/gm, '')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(QUOTED, ' ')
    .replace(/\*\*|__/g, '')
    .replace(/\u2019/g, "'")
    .split(/(?<=[.!?;])\s+|\n+/)
    .filter((piece) => piece.trim() !== '')
    .map((piece) => ({ text: piece }));
}

/** A shell text without here-documents and here-strings, with continued lines joined. */
const bare = (command: string): string =>
  command
    .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|\)|$)/g, '$3')
    .replace(/@(['"])\r?\n[\s\S]*?\n\1@/g, '""')
    .replace(/[\\`]\r?\n/g, ' ');

/** Each command of a shell text, split at && || ; | and new lines outside quotes. */
function shell(command: string): string[] {
  const text = bare(command);
  const out: string[] = [];
  let current = '';
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && quote === '"') {
      // Bash reads the next quote mark as text.
      current += text.slice(i, i + 2);
      i++;
    } else if (quote !== '') {
      if (c === quote) quote = '';
      current += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      current += c;
    } else if (c === '\n' || c === ';' || c === '|' || (c === '&' && text[i + 1] === '&')) {
      out.push(current);
      current = '';
      if (c === '&' || (c === '|' && text[i + 1] === '|')) i++;
    } else {
      current += c;
    }
  }
  out.push(current);
  return out.map((s) => s.trim()).filter(Boolean);
}

// A command that changes the computer or another folder is no change to the project.
const GLOBAL = new RegExp(
  [
    /^(\w+=\S*\s+)*(npm|pnpm|yarn|bun)\b.*\s(-g|--global|--location[= ]global|--prefix)\b/,
    /^git\s+config\b.*\s--(global|system)\b/,
  ]
    .map((one) => one.source)
    .join('|'),
);

const CLAUSE_END = /[.!?;:]\s+|[,\n]|\s(?:and|but)\s/i;
// shortcut: English only, so a ban repeated in another language counts as an order; add words when seen.
const BAN = /\b(?:not|never|no|without|stop|avoid|leave|(?:do|does|did|should|must|ca|wo)n'?t)\b/i;

/** What the user asks for, clause by clause: "load it, but never restart it" asks for the load. */
const orders = (message: string): Piece[] =>
  message
    .replace(/\u2019/g, "'")
    .split(CLAUSE_END)
    .filter((clause) => clause.trim() !== '' && !BAN.test(clause))
    .map((text) => ({ text }));

// A comma at the end of a line comes and goes with the line below it.
const lineKey = (line: string): string => line.trim().replace(/,$/, '');

export function turnTexts(work: TurnWork): TurnTexts {
  const commands = work.commands.flatMap(shell).map((text, at) => ({ text, at }));
  return {
    reply: prose(work.reply),
    commands: commands.filter((c) => !GLOBAL.test(c.text)),
    global_commands: commands.filter((c) => GLOBAL.test(c.text)),
    title: work.commits.map((m) => ({ text: m.split('\n')[0].trim() })),
    commits: work.commits.flatMap(prose),
    files: work.files
      .filter((f) => f.status !== 'D')
      .map((f) => {
        const moved = new Set(f.removed.map(lineKey));
        return {
          path: f.path,
          whole: f.after ?? f.added.join('\n'),
          added: f.added.filter((line) => !moved.has(lineKey(line))),
        };
      }),
    user: orders(work.user),
    typed: words(work.user),
  };
}

const compiled = (patterns: readonly string[]): RegExp[] => patterns.map((p) => new RegExp(p, 'i'));

function pieces(
  texts: TurnTexts,
  kind: ConditionKind,
  path?: string,
  notPath?: string,
): readonly Piece[] {
  if (kind !== 'lines' && kind !== 'file') return texts[kind];
  const [wanted, left] = [path, notPath].map((p) => (p ? new RegExp(p, 'i') : null));
  const files = texts.files.filter(
    (f) => (!wanted || wanted.test(f.path)) && !(left && left.test(f.path)),
  );
  return files.flatMap(({ path: file, whole, added }) =>
    kind === 'file'
      ? [{ text: whole, file, own: added, added }]
      : added.map((text) => ({ text, file, own: [text], added })),
  );
}

const MIN_LETTERS = 4;
const weighs = (spaced: string): boolean => spaced.replaceAll(' ', '').length >= MIN_LETTERS;
// One word can stand in a message by chance, so it takes two or a number to know a phrase again.
const isPhrase = (spaced: string): boolean => weighs(spaced) && /\d|\S \S/.test(spaced);

const withoutTags = (line: string): string => line.replace(/<[^>]*>/g, ' ');
/** A bracket, a tag or the head of a block: a line with no words of its own. */
const isFrame = (line: string): boolean =>
  /[[{(]\s*$/.test(line) || !weighs(words(withoutTags(line)));

// Where the text of a line stands: in its last quotes, behind its name, or behind a list number.
const TEXT_IN_LINE = [/"([^"]+)"\W*$/, /'([^']+)'\W*$/, /[:=]\s+(.+)$/, /^\s*\d+[.)]\s+(.+)$/];

const valuesIn = (line: string): string[] => TEXT_IN_LINE.map((r) => r.exec(line)?.[1] ?? '');

/** True when the user's message holds the text of `line`. */
function isSent(line: string, typed: string): boolean {
  return [withoutTags(line), ...valuesIn(line)]
    .map(words)
    .some((part) => weighs(part) && typed.includes(part));
}

/** True when the user ordered the found piece in this turn: they sent its text, typed the words
 * that were found, or named the file of a check that asks about any change to it. */
function isOrdered(piece: Piece, form: CheckForm, find: readonly RegExp[], texts: TurnTexts) {
  const { typed, user } = texts;
  if (!weighs(typed)) return false;
  const asksFor = (text: string): boolean => {
    const phrase = words(text);
    return isPhrase(phrase) && user.some((clause) => words(clause.text).includes(phrase));
  };
  const isTyped = (found: string): boolean => [found, ...valuesIn(found)].some(asksFor);
  if (find.every((r) => isTyped(r.exec(piece.text)?.[0] ?? ''))) return true;
  const { file, own, added } = piece;
  if (file === undefined || own === undefined || added === undefined) return asksFor(piece.text);
  const sent = (line: string): boolean => isSent(line, typed);
  if (own.every((line) => isFrame(line) || sent(line)) && added.some(sent)) return true;
  const isAnyChange = form.but_not === undefined && find.every((r) => r.test('x'));
  return isAnyChange && asksFor(file.slice(file.lastIndexOf('/') + 1));
}

/** True when the order the condition asks for holds, or it asks for none. */
function inOrder(order: CheckCondition['order'], other: Piece, found: Piece): boolean {
  if (order === undefined || found.at === undefined) return true;
  if (other.at === undefined) return false;
  return order === 'before' ? other.at < found.at : other.at > found.at;
}

/** A test of one condition against a found piece; its pieces are cut once. */
function conditionTest(texts: TurnTexts, c: CheckCondition): (found: Piece) => boolean {
  const find = compiled(c.find);
  const matched = c.in.map((kind) => ({
    kind,
    hits: pieces(texts, kind, c.path).filter((o) => find.every((r) => r.test(o.text))),
  }));
  return (found) =>
    matched.some(({ kind, hits }) =>
      hits.some(
        (o) =>
          (kind !== 'file' || !found.file || o.file === found.file) && inOrder(c.order, o, found),
      ),
    );
}

/** The first piece of the turn that breaks `form`, cut to what a question shows. */
export function findBreak(form: CheckForm, texts: TurnTexts): CheckHit | undefined {
  const find = compiled(form.find);
  const butNot = compiled(form.but_not ?? []);
  let when: ReturnType<typeof conditionTest>[] | undefined;
  let unless: ReturnType<typeof conditionTest>[] | undefined;
  for (const kind of form.in) {
    for (const piece of pieces(texts, kind, form.path, form.not_path)) {
      if (!find.every((r) => r.test(piece.text))) continue;
      if (butNot.some((r) => r.test(piece.text))) continue;
      if (isOrdered(piece, form, find, texts)) continue;
      when ??= (form.when ?? []).map((c) => conditionTest(texts, c));
      unless ??= (form.unless ?? []).map((c) => conditionTest(texts, c));
      if (when.every((holds) => holds(piece)) && !unless.some((holds) => holds(piece))) {
        return { text: piece.text.slice(0, SHOWN_CHARS), ...(piece.file && { file: piece.file }) };
      }
    }
  }
  return undefined;
}
