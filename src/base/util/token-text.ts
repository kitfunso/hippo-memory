import { createHash } from 'node:crypto';

/** Hex characters kept from a SHA-256 when it fingerprints a block, key or turn. */
export const FINGERPRINT_HEX_CHARS = 16;
/** Hex characters kept from a hash or UUID to build a short id. */
export const ID_SUFFIX_CHARS = 12;
/** Characters of a rejected-value or tombstone digest shown to a person. */
export const DIGEST_DISPLAY_CHARS = 12;
/** Length of the YYYY-MM-DD head of an ISO timestamp. */
export const DATE_PREFIX_CHARS = 10;
/** The day of an ISO time on this machine's clock, as YYYY-MM-DD, which is how sv-SE prints one. */
export function localDay(iso: string): string {
  const at = new Date(iso);
  const year = at.getFullYear();
  // Loading the locale tables costs a short command more than its search, so only odd years need them.
  if (!(year >= 1000 && year <= 9999)) return at.toLocaleDateString('sv-SE');
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${year}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}
/** Characters of memory content shown as a one-line preview. */
export const CONTENT_PREVIEW_CHARS = 80;

const CLOSING_FENCE = /\n[ \t]*(?:`{3,}|~{3,})[ \t]*$/;

/** True when the last line of `text` is a code fence, so nothing may print behind it on that line. */
export function endsInFence(text: string): boolean {
  return CLOSING_FENCE.test(text);
}

/** `text` with `tail` behind its last line, or on the next line when that one is a code fence: words
 * behind a closing fence keep the block open over the next memories. */
export function tailBehind(text: string, tail: string): string {
  if (tail === '') return text;
  const body = text.trimEnd();
  return endsInFence(body) ? `${body}\n${tail.trimStart()}` : `${body}${tail}`;
}

/** Rough token estimate: characters / 4, the single estimate behind every token budget and
 * ledger count. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Stable 16-hex-char hash of a rendered block, for change detection. */
export function blockHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, FINGERPRINT_HEX_CHARS);
}

/** A token allowance that sections pay from in print order; one that does not fit is refused
 * whole. */
export function tokenPurse(allowance: number) {
  let left = allowance;
  return {
    pays(tokens: number): boolean {
      if (tokens > left) return false;
      left -= tokens;
      return true;
    },
    left: (): number => left,
  };
}
