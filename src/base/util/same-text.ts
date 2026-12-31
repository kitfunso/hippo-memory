// One meaning of "the same text" for every path that skips, dedups or hides a memory: equal apart
// from spacing and from how an accent is spelled. A digit, sign or word that differs is a different
// value, so nothing looser may count as a copy.
import type { MemoryEntry } from '../memory/entry.js';
import { besideParts, ownLeadIn } from './beside-line.js';
import { markZeroBytes } from './zero-byte.js';

type Text = Pick<MemoryEntry, 'content' | 'leadIn'> & {
  source?: string;
  pinned?: boolean;
  scope?: string | null;
  onlyYou?: true;
};

/** `text` with each accent that stands beside its letter put into the letter. A sign that Unicode
 * swaps for another one, such as Ohm for Omega, stays: no search for the one finds the other. */
export function joinAccents(text: string): string {
  if (text.normalize('NFC') === text) return text;
  const parts: string[] = [];
  let run = '';
  for (const sign of text) {
    if (sign.normalize('NFC') === sign) run += sign;
    else {
      parts.push(run.normalize('NFC'), sign);
      run = '';
    }
  }
  return parts.join('') + run.normalize('NFC');
}

const foldSpaces = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** A zero byte counts as the sign a store keeps in its place, and a letter with a separate accent
 * as the one letter it looks like. */
export function duplicateKey(text: string): string {
  return foldSpaces(joinAccents(markZeroBytes(text)));
}

/** Unit separator: no whitespace fold touches it, so "A" + "B" never equals "A B". */
export const LEAD_IN_MARK = '\u001f';
const part = (text: string): string =>
  foldSpaces(markZeroBytes(text).replaceAll(LEAD_IN_MARK, ' '));

/** What "the same memory" compares: the content, plus its own lead-in when one is set. Each part is
 * folded first, so spacing variants still fold ("Yes.\n" + L equals "Yes." + L). An accent keeps its
 * spelling, since a store is searched for this text; compare two by `duplicateKey`. */
export function identityText(e: Pick<MemoryEntry, 'content' | 'leadIn'>): string {
  // SHORTCUT: only a no-lead-in content with a literal U+001F can equal a lead-in identity; a rehash fixes it.
  const leadIn = ownLeadIn(e);
  return leadIn ? `${part(e.content)}${LEAD_IN_MARK}${part(leadIn)}` : e.content;
}

/** A 53-bit hash (cyrb53) of the text with every space removed: texts duplicateKey calls equal
 * share it. */
export function duplicateHash(text: string): number {
  const bare = joinAccents(text.replace(/\s+/g, ''));
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < bare.length; i++) {
    const ch = bare.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** The first line of a merged row that holds `count` memories. */
export function mergedHeader(count: number): string {
  const kind = count > 2 ? 'pattern from' : 'from';
  return `[Consolidated ${kind} ${count} related ${count === 1 ? 'memory' : 'memories'}, newest first]`;
}

/** A sleep-merged row's text: a header, a blank line, then each text as a "- " bullet with its
 * later lines indented. */
export function mergedText(header: string, texts: readonly string[]): string {
  return `${header}\n\n${texts.map((t) => `- ${t.trim().replace(/\n/g, '\n  ')}`).join('\n')}`;
}

const OLD_PAIR = /^\[Consolidated from \d+ related memories\]\n\n/;

/** True for a two-row merge by an older release: it kept its newer source whole and left the other
 * out. */
export function isOldPair({ content }: Pick<MemoryEntry, 'content'>): boolean {
  const header = OLD_PAIR.exec(content);
  return header !== null && !content.startsWith('[Consolidated', header[0].length);
}

/**
 * Each source text a sleep-merged row holds; a two-row merge by an older release kept one text
 * whole after its header.
 */
export function heldTexts(entry: Text): string[] {
  const cut = entry.content.indexOf('\n\n');
  if (entry.source !== 'consolidation' || cut < 0) return [];
  const body = entry.content.slice(cut + 2);
  if (OLD_PAIR.test(entry.content)) return [body];
  return `\n${body}`
    .split('\n- ')
    .slice(1)
    .map((t) => t.replace(/\n {2}/g, '\n'));
}

/** Keys of every text a row holds word for word: its identity, plus each source text inside a
 * sleep-merged row. */
export function heldTextKeys(entry: Text): string[] {
  return [duplicateKey(identityText(entry)), ...heldTexts(entry).map(duplicateKey)];
}

export function storedTextKeys(entries: Iterable<Text>): Set<string> {
  const keys = new Set<string>();
  for (const entry of entries) for (const key of heldTextKeys(entry)) keys.add(key);
  return keys;
}

/** True for a `personal:private:<owner>` scope, any case, so a case variant is never mistaken for
 * a team scope. Here, not in base/scope: the copy key needs it, and that folder imports this one's. */
export function isPersonalScope(scope: string | null | undefined): boolean {
  return /^personal:private:/i.test(scope ?? '');
}

// Apart from an open copy, else the one left can be marked "only you" for a text the team reads.
const audience = (row: Text): string => (row.onlyYou || isPersonalScope(row.scope) ? '\u001e' : '');

/** The key an answer drops copies by. A write folds by `duplicateKey` and its own scope rules. */
export function answerKey(row: Text): string {
  return audience(row) + duplicateKey(identityText(row));
}

/** `answerKey` of the row, then of each source text it holds. */
export function answerKeys(row: Text): string[] {
  return heldTextKeys(row).map((key) => audience(row) + key);
}

/** Drops each later unpinned copy of a text, so a copy takes no place under a limit or a budget. */
export function dropLaterCopies<T>(rows: readonly T[], textOf: (row: T) => Text): T[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const key = answerKey(textOf(r));
    if (seen.has(key)) return Boolean(textOf(r).pinned);
    seen.add(key);
    return true;
  });
}

/**
 * A final result list without copies: drops each unpinned row a sleep-merged row in the list holds
 * word for word, and each later unpinned copy of a text.
 */
export function dropHeldCopies<T>(rows: readonly T[], textOf: (row: T) => Text): T[] {
  const held = new Set(rows.flatMap((r) => answerKeys(textOf(r)).slice(1)));
  const seen = new Set<string>();
  return rows.filter((r) => {
    const keys = answerKeys(textOf(r));
    // A merged row does not hold the sentences beside a line, so the line that has some still shows.
    const merged = keys.length === 1 && held.has(keys[0]) && !besideParts(textOf(r).leadIn);
    const hidden = seen.has(keys[0]) || merged;
    if (hidden && !textOf(r).pinned) return false; // rows merged by older releases can hold a pin's text
    seen.add(keys[0]);
    return true;
  });
}
