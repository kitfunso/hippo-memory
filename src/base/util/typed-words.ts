// What a model wrote that the user never typed. Claude Code tells a model the account's address and
// the working folder, so a saved rule could else hold them.
import { maskHomePaths } from './home-path.js';
import { maskEmails } from './secret-detect.js';
import { CJK_LETTERS } from './tokenize.js';

// These scripts put no space between words, so each letter counts as a word.
const UNSPACED = new RegExp(
  String.raw`[${CJK_LETTERS}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Mymr}]`,
  'gu',
);

/** The words of `text`, each between spaces, so that "allow" is not found in "disallow". A model
 * answers with each accent in its letter, whatever the keyboard of the person sent. */
export function words(text: string): string {
  const spaced = text.normalize('NFC').toLowerCase().replace(/['’]/g, '').replace(UNSPACED, ' $& ');
  return ` ${spaced.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()} `;
}

export type UntypedKind = 'address' | 'home' | 'path' | 'name' | 'number';

// From a root, or with two slashes, or a file or site name. `locales/` and `.tsx` are general words.
const PATH = /^\P{L}*(?:\p{L}:)?[\\/]\p{L}|[\\/].*[\\/]|[\p{L}\p{N}]{2}\.\p{L}{2}/u;
const NAME = /^\P{L}*\p{Lu}\p{Ll}/u;
const ENDING = /\.\p{L}+\P{L}*$/u;
const AFTER_SENTENCE = /(?<=[.!?:])\s+/;

/** "Heron's" is "Heron", and 1,000 is 1000. */
const sameSpelling = (text: string): string =>
  words(text.replace(/['’]s(?!\p{L})/gu, '').replace(/(?<=\d),(?=\d{3}(?!\d))/g, ''));

/** "10min" is "10 min", and "utf8" is "UTF-8". */
const digitsApart = (text: string): string =>
  text.replace(/(?<=\d)(?=\p{L})|(?<=\p{L})(?=\d)/gu, ' ');

function kindOf(token: string, isFirst: boolean): UntypedKind | undefined {
  if (maskEmails(token) !== token) return 'address';
  if (maskHomePaths(token) !== token) return 'home';
  if (PATH.test(token)) return 'path';
  // shortcut: a name as the first word passes, since each sentence starts with a capital.
  return NAME.test(token) && !isFirst ? 'name' : undefined;
}

/** The kinds of names, addresses, numbers and paths in `text` that `typed` does not hold. It gives
 * no words back, so a log can print the answer. */
export function untypedKinds(text: string, typed: string): ReadonlySet<UntypedKind> {
  const held = digitsApart(sameSpelling(typed));
  const isTyped = (part: string): boolean => held.includes(digitsApart(sameSpelling(part)));
  const kinds = new Set<UntypedKind>();
  for (const sentence of text.split(AFTER_SENTENCE)) {
    const tokens = sentence.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token));
    for (const [i, token] of tokens.entries()) {
      const kind = kindOf(token, i === 0);
      // The ending of a file is a general word: "node" proves "Node.js".
      const core = kind === 'path' ? token.replace(ENDING, '') : token;
      if (kind !== undefined && !isTyped(core)) kinds.add(kind);
      const numbers = sameSpelling(token).match(/\S*\d\S*/g) ?? [];
      if (kind !== 'address' && numbers.some((n) => !isTyped(n))) kinds.add('number');
    }
  }
  return kinds;
}
