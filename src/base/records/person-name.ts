// Whether a text names a person: the form names are compared in, the patterns and the cut.
import { BadRequestError } from '../errors/api-errors.js';

// Han, Kana, Hangul and Thai put no space between words, so any part of a text can hold a name.
const UNSPACED = /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Hang}\p{scx=Thai}]/u;
// One character with the marks on it, or one Hangul syllable spelled out: folded as one.
const CLUSTER = /[\u1100-\u115f]+[\u1160-\u11a7]*[\u11a8-\u11ff]*|[\s\S][\p{M}\uff9e\uff9f]*/gu;
const BEYOND_ASCII = /[\u0080-\uffff]/;
const BETWEEN = '[\\s._\\p{Pd}]';
const WORD_CHAR = '[\\p{L}\\p{N}\\p{M}]';

const foldCluster = (cluster: string): string =>
  cluster
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    // Unicode splits no mark off these letters, and an address writes them plain.
    .replace(/[łøđħı]/g, (letter) => 'lodhi'['łøđħı'.indexOf(letter)]!)
    .replace(/ς/g, 'σ')
    .replace(/[‘’ʼ]/g, "'")
    .normalize('NFC');

/** The form names are compared in (compatibility forms, lower case, accents off), with the start
 * and end in `text` of each of its code units. */
function placed(text: string) {
  let low = '';
  const from: number[] = [];
  const to: number[] = [];
  for (const m of text.matchAll(CLUSTER)) {
    const part = foldCluster(m[0]);
    for (let i = 0; i < part.length; i += 1) {
      from.push(m.index);
      to.push(m.index + m[0].length);
    }
    low += part;
  }
  return { low, from, to };
}

// Hangul letters typed one by one compose across clusters, so only they are folded one at a time.
const SPELLED_HANGUL = /[\u3130-\u318f\u3200-\u32ff\uffa0-\uffdf]/;

// `placed(text).low` without the places: the look reads every text of a store, so it must be fast.
const folded = (text: string): string => {
  if (!BEYOND_ASCII.test(text)) return text.toLowerCase();
  return SPELLED_HANGUL.test(text) ? placed(text).low : foldCluster(text);
};

// Composed first, so an accent is no letter of its own and a vowel written as a mark is one.
const canBeSearched = (name: string): boolean =>
  (name.normalize('NFC').match(/[\p{L}\p{M}]/gu)?.length ?? 0) >= (UNSPACED.test(name) ? 1 : 3);

/** A name's words as typed; "Last, First" reads as "First Last". */
function typedWords(name: string): string[] {
  const [last, ...first] = name.split(',');
  const words = [...first, last].join(' ').split(/\s+/);
  return words.filter((word) => /[\p{L}\p{N}]/u.test(word));
}

/** A name's words, each split at its dashes. */
function wordsOf(name: string): string[][] {
  if (!canBeSearched(name)) {
    throw new BadRequestError('a name needs at least three letters to be searched for');
  }
  return typedWords(name)
    .map((word) =>
      folded(word)
        .split(/\p{Pd}+/u)
        // Without its dot an initial still matches `j.smith`: the dot then stands between words.
        .map((part) => part.replace(/\.+$/, ''))
        .filter(Boolean),
    )
    .filter((parts) => parts.length > 0);
}

const unspacedAt = (part: string, at: 0 | -1): boolean => UNSPACED.test(Array.from(part).at(at)!);
/** Stands where a name was. */
export const MARK = '[removed]';

const literal = (part: string): string => part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

function joined(parts: readonly string[]): string {
  return parts
    .map((part, i) => {
      if (i === 0) return literal(part);
      const tight = unspacedAt(parts[i - 1]!, -1) && unspacedAt(part, 0);
      return `${BETWEEN}${tight ? '*' : '+'}${literal(part)}`;
    })
    .join('');
}

/** One whole-word pattern for the words in their order, and one for each "Last, First" cut. */
function patternsOf(words: readonly string[][]): string[] {
  return words.map((_, k) => {
    const head = words.slice(k).flat();
    const tail = words.slice(0, k).flat();
    const body = k === 0 ? joined(head) : `${joined(head)}\\s*,\\s*${joined(tail)}`;
    const left = unspacedAt(head[0]!, 0) ? '' : `(?<!${WORD_CHAR})`;
    const right = unspacedAt((tail.at(-1) ?? head.at(-1))!, -1) ? '' : `(?!${WORD_CHAR})`;
    return `${left}${body}${right}`;
  });
}

export const namePatterns = (names: readonly string[]): string[] =>
  names.flatMap((name) => patternsOf(wordsOf(name)));

/** The first and last word of each name of two words or more, as typed, where each can be searched
 * alone and is not itself one of the names. */
export function loneWords(names: readonly string[]): string[] {
  const words = names.flatMap((name) => {
    const typed = typedWords(name);
    return typed.length < 2 ? [] : [typed[0]!, typed.at(-1)!].filter(canBeSearched);
  });
  const known = new Set(names.map((name) => folded(name.trim())));
  // One spelling of each word, the one typed first.
  return words.filter((word) => !known.has(folded(word)) && known.add(folded(word)));
}

/** A test for any of `patterns`; no pattern means no match, not every match. */
export function tester(patterns: readonly string[]): (text: string) => boolean {
  if (patterns.length === 0) return () => false;
  const any = new RegExp(patterns.join('|'), 'u');
  return (text) => any.test(folded(text));
}

/** `text` with each of `names` it holds put through `swap`, and nothing else changed. */
function eachName(text: string, names: readonly string[], swap: (name: string) => string): string {
  const { low, from, to } = placed(text);
  const spans = namePatterns(names)
    .flatMap((pattern) =>
      Array.from(low.matchAll(new RegExp(pattern, 'gu')), (m) => ({
        start: from[m.index]!,
        end: to[m.index + m[0].length - 1]!,
      })),
    )
    .sort((a, b) => a.start - b.start);
  let out = '';
  let done = 0;
  for (const { start, end } of spans) {
    if (start >= done) out += text.slice(done, start) + swap(text.slice(start, end));
    done = Math.max(done, end);
  }
  return out + text.slice(done);
}

/** `text` with each of `names` it holds replaced by `mark`. */
export const cutNames = (text: string, names: readonly string[], mark: string): string =>
  eachName(text, names, () => mark);

/** `text` with no sentence end inside a name: "Dr. J. Zindle" becomes "Dr J Zindle". */
export const joinNames = (text: string, names: readonly string[]): string =>
  eachName(text, names, (name) => name.replace(/\.(?=\s)/g, ''));

/** Takes `names` out of a line for a log or an error text. */
export const without =
  (names: readonly string[]) =>
  (line: string): string =>
    cutNames(line, names, MARK);

/** True when `text` holds one of `names` as whole words, in any case and either accent form. */
export function matches(text: string, names: readonly string[]): boolean {
  return cutNames(text, names, '') !== text;
}
