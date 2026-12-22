// What a review queue record asks a person to decide, read from the reason hippo wrote on it.

export type ReviewKind = 'junk' | 'merge' | 'promotion' | 'instruction';

/** A sleep audit's record is junk; every other reason is a flagged instruction. */
export function reviewKindOf(reason: string): ReviewKind {
  return reason.startsWith('sleep-audit: ') ? 'junk' : 'instruction';
}
