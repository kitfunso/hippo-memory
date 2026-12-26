// What a review queue record asks a person to decide, read from the reason hippo wrote on it.

export type ReviewKind = 'junk' | 'merge' | 'promotion' | 'instruction' | 'lesson';

/** Each reason with no known prefix is a flagged instruction, so a new prefix is named here before
 * anything writes it. */
export function reviewKindOf(reason: string): ReviewKind {
  if (reason.startsWith('sleep-audit: ')) return 'junk';
  if (reason.startsWith('sleep-merge: ')) return 'merge';
  if (reason.startsWith('promotion: ')) return 'promotion';
  if (reason.startsWith('learned: ')) return 'lesson';
  return 'instruction';
}

/** The reason on a merge that sleep holds. */
export function mergeReason(sources: number): string {
  return `sleep-merge: ${sources} sources`;
}

/** The reason on an imported lesson that waits for an admin. */
export function learnedReason(what: 'revert' | 'codeowners'): string {
  return `learned: ${what}`;
}

/** What a held promotion records of its source. */
export interface PromotionSource {
  readonly id: string;
  readonly scope: string | null;
  readonly project: string | null;
  readonly askedBy: string;
}

export function promotionReason({ id, scope, project, askedBy }: PromotionSource): string {
  const from = project === null ? 'no project' : `project ${JSON.stringify(project)}`;
  const at = scope === null ? 'no scope' : `scope ${JSON.stringify(scope)}`;
  return `promotion: ${JSON.stringify(askedBy)} asked to share ${id} from ${from}, ${at}`;
}

// A JSON string with its quotes, narrow enough that JSON.parse takes every match.
const QUOTED = String.raw`("(?:[^"\\\u0000-\u001f]|\\["\\bfnrt/]|\\u[0-9a-fA-F]{4})*")`;
const PROMOTION = new RegExp(
  `^promotion: ${QUOTED} asked to share (\\S+) from (?:project ${QUOTED}|no project), (?:scope ${QUOTED}|no scope)$`,
);

/** The source a promotion's reason names; null for any other text. */
export function promotionSourceOf(reason: string): PromotionSource | null {
  const [, askedBy, id, project, scope] = PROMOTION.exec(reason) ?? [];
  if (askedBy === undefined || id === undefined) return null;
  const name = (quoted: string | undefined): string | null =>
    quoted === undefined ? null : String(JSON.parse(quoted));
  return { id, scope: name(scope), project: name(project), askedBy: String(JSON.parse(askedBy)) };
}

/** What a reviewer who is not an admin decides. A new kind stays closed. */
export const MEMBER_REVIEW_KINDS: ReadonlySet<ReviewKind> = new Set(['instruction', 'junk']);
