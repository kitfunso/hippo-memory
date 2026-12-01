import { blockHash } from '../util/token-text.js';

export function failureSignature(text: string): string {
  return text
    .toLowerCase()
    .replace(/[0-9a-f]{7,}/g, '#')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

export function failureHash(text: string): string {
  return blockHash(failureSignature(text));
}
