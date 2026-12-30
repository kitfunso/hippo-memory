// What a deleted note leaves behind: keyed marks of its words, never a text or a plain hash. Every
// rule about words, rows and places stands here, so a second store only looks marks up. A change of
// the words or the forms makes stored marks useless: tests/store/forgotten-values.test.ts pins them.
import { createHmac } from 'node:crypto';
import type { MemoryEntry } from '../memory/entry.js';
import { isQuarantineScope, QUARANTINE_SCOPE_PREFIX } from '../memory/liveness.js';
import type { CaptureWriteOptions } from '../ports/store/capture.js';
import { derivationScope, quarantineScopeFor } from '../scope/recall-scope.js';
import { CORRECTIONS, LEAD_LABEL } from '../session/lead-label.js';
import { SESSION_DIGEST_TAG, withoutChangedFiles } from '../session/session-digest-row.js';
import { maskHomePaths } from '../util/home-path.js';
import { identityText, LEAD_IN_MARK } from '../util/same-text.js';
import { maskEmails, redactSecretsStrict } from '../util/secret-detect.js';

/** The most words of a deleted sentence that count. */
export const MAX_FORM_WORDS = 40;
/** The most forms, so marks, that one deleted note leaves. */
export const MAX_FORMS = 200;
/** A shorter sentence inside a longer note leaves no form of its own. */
const MIN_SENTENCE_WORDS = 3;
const LEAD_CUTS = 4;
const UNSCOPED = quarantineScopeFor(null);

type Said = Pick<MemoryEntry, 'content'> & Partial<Pick<MemoryEntry, 'leadIn'>>;
type Named = Said &
  Partial<Pick<MemoryEntry, 'source' | 'tags'>> & {
    /** A person delete must leave unrelated sentences in the same message free. */
    readonly named?: (sentence: string) => boolean;
  };
type Placed = Partial<Pick<MemoryEntry, 'scope' | 'originProject'>>;

/** Where a mark counts: '' for a shared or public note, and '' for a note of every project. */
export interface ForgottenPlace {
  readonly scope: string;
  readonly project: string;
}

const CJK = String.raw`\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Thai}`;
// Signs stay in a word, so C++ is not C and >= is not <=.
const WORD = new RegExp(
  String.raw`[${CJK}]|[^\s,;!?()[\]{}|"*\x60\u2013\u2014\u2026\u201c\u201d\u00ab\u00bb` +
    String.raw`\u3001\u3002\uff01\uff0c\uff1f${CJK}]+`,
  'gu',
);
const ONE_CJK = new RegExp(`^[${CJK}]$`, 'u');
const EDGE: ReadonlySet<string> = new Set(["'", '.', ':', '/', '_', '-']);
const SAYS = /[\p{L}\p{N}\p{Sm}\p{Sc}]/u;
const MARKER = /^(?:[ \t]*(?:[-*+\u2022>#|]+|\d{1,3}[.)])[ \t]+)+/gm;
// A star between two digits is a sum and stays.
const EMPHASIS =
  /(?<![*`])(?:(?<!\d)[*`]+|[*`]+(?![\d*`]))|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu;
const NOT: ReadonlySet<string> = new Set(
  "not no never don't dont doesn't didn't isn't can't cannot won't shouldn't stop without".split(
    ' ',
  ),
);
const FILL: ReadonlySet<string> = new Set('need needs have to longer any more'.split(' '));
// An opening word ends here, so the first part of "Note-taking" and of "note.md" is none.
const ENDS = String.raw`(?=[\s,;!?)\]"\u201d\u2013\u2014\u2026]|[.:](?:\s|$)|$)`;
const OPENER =
  String.raw`^(?:(?:please|remember|note|from now on|going forward|also|and)(?: that)?${ENDS}[,:]?` +
  String.raw`|(?:${CORRECTIONS}|yes|ok|okay|so|but|well|again|actually|sorry)(?:,|[:.](?=\s|$))) *`;
const LEAD = new RegExp(`${LEAD_LABEL.source}|${OPENER}`, 'i');
// "Remember this:" goes here, since the capture keeps it and its note says the same without it.
const SIGN = /^(?:(?:[-+\u2022>#|]+|\d+[.)])\s+|(?:remember|note) this:)/i;
const LABEL = /^(?:\[[^\]\n]{1,40}\] *|[^.:!?\n]{1,40}(?::| [-\u2013\u2014]) +)(?=\S)/;
const SOURCE = /\([^()\n]{1,60}\)(?=[.!]?$)/;
// The space stands first, so a long run of quotes is looked back over once and not once per quote.
const SENTENCE = new RegExp(
  String.raw`(?=\s)(?<=[.!?\u2026]["')\]\u201d\u2019]*)\s+|(?<=[\u3002\uff01\uff1f])` +
    String.raw`|\n(?=[ \t]*(?:\n|[-*+\u2022>#|]|\d{1,3}[.)]\s))`,
);

interface Word {
  readonly w: string;
  readonly at: number;
  readonly end: number;
  /** A mark or a line end stands between this word and the one before it. */
  start: boolean;
}

/** The address of each link cut. A run is searched up to its last ")", so each "](" finds an end. */
function withoutAddresses(text: string): string {
  if (!text.includes('](')) return text;
  return text.replace(/\S+/g, (run) => {
    const end = run.lastIndexOf(')') + 1;
    return run.slice(0, end).replace(/\](?:\([^)\s]*\))+/g, ']') + run.slice(end);
  });
}

/** The text without its bold and code signs, which can stand inside a word. */
const plain = (text: string): string => text.normalize('NFC').replace(EMPHASIS, '');

const clean = (text: string): string =>
  withoutAddresses(plain(text).replace(/[\u2018\u2019]/g, "'")).toLowerCase();

function wordsOf(text: string): Word[] {
  const t = clean(text).replace(MARKER, '');
  const out: Word[] = [];
  for (const { 0: run, index } of t.matchAll(WORD)) {
    if (!SAYS.test(run)) continue;
    let at = index;
    let end = at + run.length;
    while (EDGE.has(t[end - 1])) end--;
    // A sign before a word stays: "/tmp", "./tmp", ".env" and "--force" each say something else.
    while (t[at] === "'") at++;
    const gap = out.length === 0 ? '\n' : t.slice(out[out.length - 1].end, at);
    out.push({ w: t.slice(at, end), at, end, start: /\S|\n/.test(gap) });
  }
  return out;
}

const joined = (words: readonly Word[]): string => words.map(({ w }) => w).join(' ');

/** A long sentence can fill the mark before the name appears. */
function form(text: string, named?: Named['named']): string {
  const words = wordsOf(text).slice(0, MAX_FORM_WORDS);
  const mark = joined(words);
  return named && words.length === MAX_FORM_WORDS && !named(mark) ? '' : mark;
}

function withoutLead(text: string): string {
  let s = text.trim();
  for (let i = 0; i < LEAD_CUTS; i++) s = s.replace(SIGN, '').replace(LEAD, '').trim();
  return s;
}

/** A Chinese, Japanese or Thai character counts as half a word. */
const size = (f: string): number =>
  f.split(' ').reduce((sum, w) => sum + (ONE_CJK.test(w) ? 0.5 : 1), 0);

// The mark between a text and its lead-in is no space, so it would join two words.
const saidText = (row: Said): string => identityText(row).replaceAll(LEAD_IN_MARK, '\n');

/** An initial can put a sentence break inside the name being forgotten. */
function sentences(text: string, named?: Named['named']): string[] {
  const said = clean(text);
  if (!named) return said.split(SENTENCE);
  const parts = said.replace(/(?<![\p{L}\p{N}])(\p{L})\.(?=\s+\p{L}\.)/gu, '$1').split(SENTENCE);
  const out: string[] = [];
  for (const part of parts) {
    const last = out.at(-1);
    if (last && !named(last) && !named(part) && named(`${last} ${part}`)) {
      out[out.length - 1] = `${last} ${part}`;
    } else out.push(part);
  }
  return out;
}

/** Adds the forms of each sentence and line, also without a label before it or a source after it. */
function addSentences(out: Set<string>, text: string, named?: Named['named']): void {
  const parts = sentences(text, named)
    .flatMap((part) => [part, ...part.split('\n')])
    .filter((part) => !part.trimEnd().endsWith(':'));
  for (const part of new Set(parts)) {
    if (out.size >= MAX_FORMS) return;
    const said = withoutLead(part);
    const bare = withoutLead(said.replace(LABEL, '').replace(SOURCE, ''));
    for (const sentence of [said, bare]) {
      if (named && !named(sentence)) continue;
      const f = form(sentence, named);
      if (f && size(f) >= MIN_SENTENCE_WORDS) out.add(f);
    }
  }
}

/** Local chat saves keep home folders, shared saves mask them as well. */
function spellings(text: string): string[] {
  const local = maskEmails(redactSecretsStrict(text));
  return [...new Set([local, text, maskHomePaths(local)])];
}

/** Every form that the delete of this row marks: the words of the whole text and of each sentence
 * and line, as local and shared chat saves store them and as they stand. A row with a
 * lead-in, and one sleep made, counts as a whole only; a session digest leaves its files out. */
export function deletedForms(row: Named): string[] {
  const text = withoutChangedFiles({ ...row, content: saidText(row) });
  const wholeOnly = Boolean(row.leadIn) || row.source === 'consolidation';
  const out = new Set<string>();
  for (const said of spellings(text)) {
    const bare = plain(said);
    for (const part of [bare, withoutLead(bare.replace(/\s+/g, ' '))]) {
      const f = form(part, row.named);
      if (f) out.add(f);
    }
    if (!wholeOnly) addSentences(out, bare, row.named);
  }
  return [...out].slice(0, MAX_FORMS);
}

const wholeWords = (text: string): string =>
  joined(wordsOf(withoutLead(plain(text).replace(/\s+/g, ' '))));

/** Tests whether a row says this note and no more, apart from a label and opening words. A question
 * with the words of the note is no copy, and a note with no words has none. */
export function copyTest(note: Said): (row: MemoryEntry) => boolean {
  const text = saidText(note);
  const same = new Set(spellings(text).map(wholeWords).filter(Boolean));
  // Only the original observed save is safe to remove. An edit may have since gone stale.
  return (row) =>
    row.confidence === 'observed' &&
    row.source !== SESSION_DIGEST_TAG &&
    !/[?\uff1f]$/.test(row.content.trimEnd()) &&
    same.has(wholeWords(saidText(row)));
}

/** Whether the words of one of these forms stand in the row, as for a text said before the delete. */
export function holdsForm(row: Said, forms: readonly string[]): boolean {
  const text = ` ${joined(wordsOf(saidText(row)))} `;
  const near = forms.filter((f) => text.includes(` ${f} `));
  if (near.length === 0) return false;
  const runs = new Set(wordRuns(row, [...new Set(near.map(wordCount))]));
  return near.some((f) => runs.has(f));
}

/** For each word, whether a "not" word stands right before it, small words between them skipped.
 * "no use pnpm" is an answer and then the rule; "no need to use pnpm" is a "not". */
function negatedWords(words: readonly Word[]): boolean[] {
  let before = '';
  return words.map(({ start }, i) => {
    const last = i === 0 || start ? '' : words[i - 1].w;
    const skipped = FILL.has(last);
    if (!skipped) before = last;
    return NOT.has(before) && !(before === 'no' && !skipped);
  });
}

/** Each run of words of this row that a mark can hold back, for the lengths that a store has. A run
 * right after a "not" word is none. A short run must be the whole text, with or without its lead. */
export function wordRuns(row: Said, lengths: readonly number[]): string[] {
  const said = saidText(row);
  const words = wordsOf(said);
  const negated = negatedWords(words);
  const text = joined(words);
  const starts: number[] = [];
  let next = 0;
  for (const { w } of words) {
    starts.push(next);
    next += w.length + 1;
  }
  starts.push(next);
  const out = new Set<string>();
  if (lengths.some((n) => n < MIN_SENTENCE_WORDS)) {
    const bare = wholeWords(said);
    const n = wordCount(bare);
    if (bare && n < MIN_SENTENCE_WORDS && lengths.includes(n)) out.add(bare);
  }
  for (let s = 0; s < words.length; s++) {
    if (negated[s]) continue;
    for (const n of lengths) {
      if (s + n > words.length || (n < MIN_SENTENCE_WORDS && n !== words.length)) continue;
      out.add(text.slice(starts[s], starts[s + n] - 1));
    }
  }
  return [...out];
}

function scopeOf({ scope }: Placed): string {
  if (scope == null || scope === UNSCOPED) return '';
  const own = isQuarantineScope(scope) ? scope.slice(QUARANTINE_SCOPE_PREFIX.length) : scope;
  return derivationScope(own) ?? '';
}

/** The one place that the delete of this row marks; a held row counts under the scope it was held
 * from. */
export function placeOf(row: Placed): ForgottenPlace {
  return { scope: scopeOf(row), project: row.originProject ?? '' };
}

/** Every place whose marks hold this row back: its own and the shared scope, under each name of its
 * project and for all projects. `projectNames` counts only when the row is of that project. */
export function placesOf(row: Placed, projectNames: readonly string[]): ForgottenPlace[] {
  const own = row.originProject;
  const names = own == null || projectNames.includes(own) ? projectNames : [own];
  const scopes = new Set([scopeOf(row), '']);
  const projects = new Set([...names, '']);
  return [...scopes].flatMap((scope) => [...projects].map((project) => ({ scope, project })));
}

/** Preview and save ask about the same rows, project names and times. */
export function captureQuestion(
  rows: readonly MemoryEntry[],
  { dedup, saidAt, chatStartedAt }: Pick<CaptureWriteOptions, 'dedup' | 'saidAt' | 'chatStartedAt'>,
) {
  const projectNames = [...(dedup.project ?? []), ...(dedup.ruleProject ?? [])];
  const checks = () =>
    rows.map((row, i) => ({ row, projectNames, saidAt: saidAt?.[i] ?? chatStartedAt }));
  return { tenantId: rows[0].tenantId, checks };
}

/** The mark of one form in one place, which nobody without the store's key can test a text against. */
export function markOf(
  key: string,
  at: { readonly tenantId: string; readonly place: ForgottenPlace; readonly form: string },
): string {
  const { tenantId, place, form: words } = at;
  return createHmac('sha256', key)
    .update(JSON.stringify([tenantId, place.scope, place.project, words]))
    .digest('hex');
}

/** How many words a form has: the length a later question tries. */
export const wordCount = (f: string): number => f.split(' ').length;
