// What a review queue record asks a person to decide, read from the reason hippo wrote on it.

export type ReviewKind = 'junk' | 'merge' | 'promotion' | 'instruction';

/** Each reason with no known prefix is a flagged instruction, so a new prefix is named here before
 * anything writes it. */
export function reviewKindOf(reason: string): ReviewKind {
  if (reason.startsWith('sleep-audit: ')) return 'junk';
  if (reason.startsWith('sleep-merge: ')) return 'merge';
  if (reason.startsWith('promotion: ')) return 'promotion';
  return 'instruction';
}

/** The reason on a merge that sleep holds. */
export function mergeReason(sources: number): string {
  return `sleep-merge: ${sources} sources`;
}

/** What a reviewer who is not an admin decides. A new kind stays closed. */
export const MEMBER_REVIEW_KINDS: ReadonlySet<ReviewKind> = new Set(['instruction', 'junk']);
