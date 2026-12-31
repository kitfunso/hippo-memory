// Whether a text names a person: the patterns and the cut.
import { BadRequestError } from '../errors/api-errors.js';
import { folded, nameWords, placed, UNSPACED, WORD_CHAR } from './forgotten-value.js';

const BETWEEN = '[\\s._\\p{Pd}]';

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

/** `text` with each of `names` it holds replaced by `mark`. */
export function cutNames(text: string, names: readonly string[], mark: string): string {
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
    if (start >= done) out += text.slice(done, start) + mark;
    done = Math.max(done, end);
  }
  return out + text.slice(done);
}

/** The words of a name in each order a text can give them: "jane doe" and "doe jane". */
export function nameForms(name: string): string[][] {
  const typed = typedWords(name);
  return typed.map((_, k) => [...typed.slice(k), ...typed.slice(0, k)].flatMap(nameWords));
}

/** Takes `names` out of a line for a log or an error text. */
export const without =
  (names: readonly string[]) =>
  (line: string): string =>
    cutNames(line, names, MARK);

/** True when `text` holds one of `names` as whole words, in any case and either accent form. */
export function matches(text: string, names: readonly string[]): boolean {
  return cutNames(text, names, '') !== text;
}
