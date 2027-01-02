// The repeat-error rule: a rated failure repeats when another session hit its signature first.
import type { FailureOutcome } from '../ports/store/rejections.js';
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

export const RATED_OUTCOMES = [
  'stored',
  'duplicate',
  'store-failed',
] as const satisfies readonly FailureOutcome[];

/** One rated failure_log row with a session and a signature, read oldest first. */
export interface RatedFailure {
  ts: string;
  sessionId: string;
  sigHash: string;
}

/** Rated failures and repeats in one session. */
export interface SessionFailures {
  sessionId: string;
  /** Errors in the window; a skipped failure is none. */
  failures: number;
  /** Of those, failures whose signature another session hit first. */
  repeats: number;
}

/** How many rated failures since `sinceIso` have a signature that an earlier row holds. */
export function failuresSeenBefore(rows: readonly RatedFailure[], sinceIso: string): number {
  const seen = new Set<string>();
  let again = 0;
  for (const { ts, sigHash } of rows) {
    if (ts >= sinceIso && seen.has(sigHash)) again++;
    seen.add(sigHash);
  }
  return again;
}

/** Rated failures per session since `sinceIso`, the input for repeat-error rate per arm. */
export function failuresPerSession(
  rows: readonly RatedFailure[],
  sinceIso: string,
): SessionFailures[] {
  const firstSession = new Map<string, string>();
  const bySession = new Map<string, SessionFailures>();
  for (const row of rows) {
    if (!firstSession.has(row.sigHash)) firstSession.set(row.sigHash, row.sessionId);
    // Rows before the window are not counted but still decide which session hit a signature first.
    if (row.ts < sinceIso) continue;
    const repeat = firstSession.get(row.sigHash) !== row.sessionId;
    const s = bySession.get(row.sessionId) ?? { sessionId: row.sessionId, failures: 0, repeats: 0 };
    bySession.set(row.sessionId, {
      ...s,
      failures: s.failures + 1,
      repeats: s.repeats + (repeat ? 1 : 0),
    });
  }
  return [...bySession.values()];
}
