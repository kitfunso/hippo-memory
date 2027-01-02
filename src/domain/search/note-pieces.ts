// Shows a long found note by its best pieces: the sentence that fits the question, with the one before
// it and the one after it. The best pieces of all found notes share the budget.
import { shownText } from '../../base/memory/lead-in.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { indexTokenize, queryTokenize } from '../../base/util/tokenize.js';
import { MAX_SENTENCE, unitsOf, type Unit } from './note-units.js';

/** A note longer than this shows as pieces; one up to it shows whole. */
const WHOLE_NOTE_CHARS = 1200;
/** The mark of a cut, on a line of its own. */
const CUT_MARK = '[...]';
/** The mark of a cut after which nothing shown before says what the text is about. */
const NEW_PART = '[... a new part]';
/** SHORTCUT: later long notes of one recall stay whole; an index of units made at saving lifts this. */
const MAX_CUT_CHARS = 1_000_000;

// BM25 over units, with the usual constants.
const K1 = 1.2;
const B = 0.75;
const USUAL_WORDS = 25;
/** How much a word in the sentence next to a unit counts for the unit. */
const BESIDE = 0.5;
/** The share of a unit's worth that comes from its note's place in the search. */
const PLACE_SHARE = 0.5;
/** The place at which that share has fallen to half. */
const HALF_PLACE = 10;
/** Tokens a row prints around its text, and a cut inside it. */
const ROW_TOKENS = 70;
const MARK_TOKENS = 4;

/** A found row, as each surface holds it. */
export interface PieceRow {
  readonly id: string;
  readonly content: string;
  readonly leadIn?: string | null;
  /** Shows whole at any length. */
  readonly whole?: boolean;
}

/** What a cut row shows in place of its content. */
export interface NotePieces {
  /** The pieces, a mark at each cut, and a closing line that says how to read all of it. */
  readonly text: string;
  readonly wholeChars: number;
}

/** A row's place in the search, and its pieces when it is cut. */
export interface ShownRow {
  readonly at: number;
  readonly pieces?: NotePieces;
}

interface Note {
  readonly at: number;
  readonly row: PieceRow;
  readonly units: readonly Unit[];
  readonly long: boolean;
}

/** A unit by its place in its note, the note by its place among the notes. */
interface Scored {
  readonly note: number;
  readonly index: number;
  readonly score: number;
  readonly worth: number;
}

/** "deploying", "deploys" and "deployed" meet as one word. */
const stem = (word: string): string =>
  /^[a-z]{5,}$/.test(word) ? word.replace(/(?:ing|ed|es|e|s)$/, '') : word;

/** How many words a unit has, and how often each word of the question stands in it. */
function countWords(text: string, terms: ReadonlyMap<string, number>) {
  const words = indexTokenize(text);
  const hits = Array.from({ length: terms.size }, () => 0);
  for (const word of words) {
    const term = terms.get(stem(word));
    if (term !== undefined) hits[term]++;
  }
  return { size: words.length, hits };
}

type Counted = ReturnType<typeof countWords>;

/** The unit's own count, and a part of the count of the unit on each side of it. */
function withBeside(units: readonly Counted[], at: number, count: (u: Counted) => number): number {
  const beside = [units[at - 1], units[at + 1]].filter((u) => u !== undefined);
  return count(units[at]) + BESIDE * beside.reduce((sum, u) => sum + count(u), 0);
}

/** The BM25 score of each unit for the question, from the note and the question alone, so a note
 * shows the same sentences whatever else was found. It is a share of what the words of the question
 * weigh, so a note of few units is not worth less than one of many. */
function unitScores({ row, units }: Note, terms: ReadonlyMap<string, number>): number[] {
  const counted = units.map((u) => countWords(row.content.slice(u.from, u.to), terms));
  const idf = Array.from({ length: terms.size }, (_, t) => {
    const holders = counted.filter((u) => u.hits[t] > 0).length;
    return Math.log((units.length - holders + 0.5) / (holders + 0.5) + 1);
  });
  const weight = idf.reduce((sum, w) => sum + w, 0) || 1;
  return counted.map((_, at) => {
    const room = K1 * (1 - B + (B * withBeside(counted, at, (u) => u.size)) / USUAL_WORDS);
    const score = idf.reduce((sum, w, t) => {
      const hits = withBeside(counted, at, (u) => u.hits[t]);
      return hits === 0 ? sum : sum + (w * hits * (K1 + 1)) / (hits + room);
    }, 0);
    return score / weight;
  });
}

/** The units worth a place, the best first: each unit of a long note that has a word of the question,
 * else that note's first unit, and one for a whole note. */
function rankUnits(notes: readonly Note[], query: string): Scored[] {
  const words = [...new Set(queryTokenize(query).map(stem))];
  const terms = new Map(words.map((word, t) => [word, t]));
  const scores = notes.map((note) => unitScores(note, terms));
  const top = scores.flat().reduce((a, b) => Math.max(a, b), 0) || 1;
  return scores
    .flatMap((own, note) => {
      const place = PLACE_SHARE / (1 + notes[note].at / HALF_PLACE);
      const units = own.map((score, index): Scored => {
        return { note, index, score, worth: ((1 - PLACE_SHARE) * score) / top + place };
      });
      const best = units.reduce((a, b) => (b.score > a.score ? b : a));
      return units.filter((u) => u === best || (notes[note].long && u.score > 0));
    })
    .sort((a, b) => b.worth - a.worth || a.note - b.note || a.index - b.index);
}

/** The picked units of each note. */
type Picks = Map<number, Set<number>>;

/** The units a pick adds to its note: itself and the one on each side, but no long block beside it. */
function freshUnits({ units, long }: Note, index: number, held?: ReadonlySet<number>): number[] {
  if (!long) return held ? [] : units.map((_, i) => i);
  return [index - 1, index, index + 1].filter((i) => {
    const unit = units[i];
    if (unit === undefined || held?.has(i)) return false;
    return i === index || unit.to - unit.from <= MAX_SENTENCE;
  });
}

/** What showing `fresh`, picked for the unit `index`, adds to the answer. */
function costOf(
  { units, long, row }: Note,
  { fresh, lead, held }: { fresh: readonly number[]; lead?: Unit['lead']; held?: unknown },
): number {
  if (!long) return ROW_TOKENS + estimateTokens(shownText(row));
  const chars = fresh.reduce((sum, i) => sum + units[i].to - units[i].from + 1, 0);
  const marks = held ? MARK_TOKENS : ROW_TOKENS + estimateTokens(row.leadIn ?? '');
  return marks + (chars + (lead ? lead.to - lead.from : 0)) / 4;
}

function fillBudget(notes: readonly Note[], ranked: readonly Scored[], budget: number): Picks {
  const picks: Picks = new Map();
  const paid = new Set<Unit['lead']>();
  let left = budget;
  for (const { note, index } of ranked) {
    const held = picks.get(note);
    const fresh = freshUnits(notes[note], index, held);
    if (fresh.length === 0) continue;
    const { lead } = notes[note].units[index];
    const cost = costOf(notes[note], { fresh, held, lead: paid.has(lead) ? undefined : lead });
    if (cost > left) continue;
    left -= cost;
    paid.add(lead);
    if (!held) picks.set(note, new Set(fresh));
    else for (const i of fresh) held.add(i);
  }
  return picks;
}

/** `from`, or the start of its line when only the indent stands before it. */
function withIndent(content: string, from: number): number {
  let at = from;
  while (at > 0 && ' \t'.includes(content[at - 1])) at--;
  return at === 0 || content[at - 1] === '\n' ? at : from;
}

/** Whether `unit` can go on under what a part that starts with `first` shows. */
function isLedIn({ lead }: Unit, first: Unit): boolean {
  if (!lead || lead === first.lead) return true;
  return lead.from >= first.from && lead.to > lead.from;
}

/** The mark and the line to show over a part that starts with `first`. A plain mark stands for a cut in
 * one line, or between the items of a list whose line shows; any other starts a new part. */
function over(
  content: string,
  { first, last, skipped }: { first: Unit; last?: Unit; skipped: readonly Unit[] },
): string[] {
  const { lead, line } = first;
  const cut = skipped.length > 0 ? [CUT_MARK] : [];
  const isMiddle = (skipped.at(-1) ?? last)?.line === line;
  const isInOne = last?.line === line && !content.slice(last.to, first.from).includes('\n');
  const isInList = lead !== undefined && last?.lead === lead && !isMiddle;
  if (isInOne || isInList) return cut;
  const mark = last ? [NEW_PART] : cut;
  if (!lead) return mark;
  if (lead.from === lead.to) return [NEW_PART];
  const isApart = content.slice(lead.to, first.from).trim() !== '';
  return [...mark, content.slice(lead.from, lead.to), ...(isApart ? [CUT_MARK] : [])];
}

/** The picked units in reading order, with a mark at each cut. */
function pieceText(content: string, units: readonly Unit[], picked: ReadonlySet<number>): string {
  const shown = [...picked].sort((a, b) => a - b);
  const parts: string[] = [];
  let next = 0;
  let last: Unit | undefined;
  for (let i = 0; i < shown.length; i++) {
    const at = shown[i];
    const first = units[at];
    parts.push(...over(content, { first, last, skipped: units.slice(next, at) }));
    while (shown[i + 1] === shown[i] + 1 && isLedIn(units[shown[i + 1]], first)) i++;
    next = shown[i] + 1;
    last = units[next - 1];
    if (first.opening !== undefined) parts.push(first.opening);
    parts.push(content.slice(withIndent(content, first.from), last.to));
    if (last.closing !== undefined) parts.push(last.closing);
  }
  if (next < units.length) parts.push(CUT_MARK);
  return parts.join('\n');
}

/** The row's pieces; nothing when they are all of it, or no shorter. */
function piecesOf({ row, units }: Note, picked: ReadonlySet<number>): NotePieces | undefined {
  const { id, content } = row;
  const wholeChars = content.length;
  const closing = `[pieces of a note of ${wholeChars} characters; all of it: hippo inspect ${id}]`;
  const text = `${pieceText(content, units, picked)}\n${closing}`;
  return picked.size === units.length || text.length >= wholeChars
    ? undefined
    : { text, wholeChars };
}

/** The notes that can be cut or stand beside a cut one; not a row past the bound or one of blanks. */
function notesOf(rows: readonly PieceRow[]): Note[] {
  let room = MAX_CUT_CHARS;
  return rows.flatMap((row, at) => {
    const { content, whole } = row;
    const long = !whole && content.length > WHOLE_NOTE_CHARS;
    if (long) room -= content.length;
    const units = long && room < 0 ? [] : unitsOf(content);
    return units.length === 0 ? [] : [{ at, row, units, long }];
  });
}

/** The rows with each long note cut to its best pieces for `query`: first those whose pieces fit in
 * `budget` tokens together, then the others, both in the order given. */
export function showPieces(rows: readonly PieceRow[], query: string, budget: number): ShownRow[] {
  const notes = notesOf(rows);
  if (!notes.some(({ long }) => long)) return rows.map((_, at) => ({ at }));
  const ranked = rankUnits(notes, query);
  const picks = fillBudget(notes, ranked, budget);
  const fits = new Set([...picks.keys()].map((note) => notes[note].at));
  for (const { note, index } of ranked) {
    if (!picks.has(note)) picks.set(note, new Set(freshUnits(notes[note], index)));
  }
  const cut = new Map(
    [...picks].map(([note, picked]) => [
      notes[note].at,
      notes[note].long ? piecesOf(notes[note], picked) : undefined,
    ]),
  );
  const shown = rows.map((_, at): ShownRow => ({ at, pieces: cut.get(at) }));
  return [...shown.filter(({ at }) => fits.has(at)), ...shown.filter(({ at }) => !fits.has(at))];
}
