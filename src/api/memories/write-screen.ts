// The one screen every caller's write of new text runs: who is screened, what the instruction check finds, and
// whether the row is held for review or kept framed. remember, rememberUntrusted and supersede call it.
import type { LeadInText } from '../../base/memory/lead-in.js';
import type { ConnectorWrite, ConnectorWrites } from '../../base/ports/store.js';
import { isPersonalScope } from '../../base/scope/recall-scope.js';
import { quarantineScopeFor, reviewWriterOf } from '../../domain/trust/quarantine.js';
import {
  INSTRUCTION_LIKE_TAG,
  instructionIn,
  type InstructionDetection,
  UNTRUSTED_ORIGIN_TAG,
} from '../../domain/trust/instruction-detect.js';
import { assertNoZeroByte, BadRequestError } from '../../base/errors/api-errors.js';
import { sharedStoreOf, type Actor, type Context, type ContextWith } from '../types.js';

/** The groups that hold a flagged write: the write that commits its review record, and the
 * queue it is released from. */
export type ReviewGroup = 'connectorWrites' | 'quarantine';

/** The group that writes a held row with its review record; undefined on a store with no queue to release it. */
export function reviewerOf(ctx: ContextWith<never, ReviewGroup>): ConnectorWrites | undefined {
  return reviewWriterOf(ctx.store);
}

export interface SourceMarks {
  readonly tags?: readonly string[];
  readonly artifactRef?: string;
  readonly local?: { readonly importer?: true };
}

/** On a shared store recall frames a row, and brings it into every project, by where these marks say it came from. */
export function assertNoSourceMarks(ctx: Context, { tags, artifactRef, local }: SourceMarks): void {
  if (local?.importer || !sharedStoreOf(ctx)) return;
  if (tags?.some((tag) => /^\s*source:/i.test(tag))) {
    throw new BadRequestError(
      'only a connector or an importer can set a tag that starts with "source:"',
    );
  }
  if (/^\s*(?:slack|github):\/\//i.test(artifactRef ?? '')) {
    throw new BadRequestError(
      'only a connector or an importer can set an artifact reference that starts with slack:// or github://',
    );
  }
}

export interface ScreenInput {
  /** The row's content and its normalized lead-in, kept apart so the check reads their join both ways. */
  readonly text: LeadInText;
  /** The tag list the row stores, screened like the content, before the marks this call adds. Supersede passes
   * the inherited tags, which can hold code marks no pattern matches. */
  readonly tags?: readonly string[];
  /** The scope the caller asked for. */
  readonly scope: string | null;
  /** Connector content an agent doesn't control: always screened, and tagged with its origin. */
  readonly untrusted: boolean;
  /** A connector's own rule that holds the write whatever the check finds; read only when `untrusted`. */
  readonly rule?: { readonly reason: string };
  /** The store writes a review record beside a held row. */
  readonly holds: boolean;
}

export interface ScreenVerdict {
  /** The scope to write: the one asked for, or its quarantine scope when held. */
  readonly scope: string | null;
  /** Tags the row adds to its own. */
  readonly marks: readonly string[];
  /** The review record of a held write. */
  readonly quarantine: ConnectorWrite['quarantine'];
}

const NOT_FLAGGED: InstructionDetection = { flagged: false, reason: null };

export function screenWrite(actor: Actor, input: ScreenInput): ScreenVerdict {
  // A connector cannot send its text again, so the row write marks the character there instead.
  if (!input.untrusted) {
    assertNoZeroByte('memory content', input.text.content);
    assertNoZeroByte('lead-in', input.text.leadIn);
  }
  const screened = input.untrusted || sharesAsMember(actor, input.scope);
  const tags = input.tags ?? [];
  // A pattern can span the lead-in and the content, or the content and the tags the hook prints after it.
  const detection = screened ? instructionIn(input.text, tags) : NOT_FLAGGED;
  // Only a connector's rule may hold a write; a client body never reaches `rule`.
  const reason = holdReason(detection, input.untrusted ? input.rule : undefined);
  const quarantine =
    input.holds && reason !== null ? { originalScope: input.scope, reason } : undefined;
  const marks = [
    ...(input.untrusted ? [UNTRUSTED_ORIGIN_TAG] : []),
    ...(!input.untrusted && detection.flagged ? [INSTRUCTION_LIKE_TAG] : []),
  ];
  return { scope: quarantine ? quarantineScopeFor(input.scope) : input.scope, marks, quarantine };
}

/** `tags` plus each mark it lacks. */
export function markedTags(
  tags: string[] | undefined,
  marks: readonly string[],
): string[] | undefined {
  const added = marks.filter((mark) => !(tags ?? []).includes(mark));
  return added.length > 0 ? [...(tags ?? []), ...added] : tags;
}

/** A non-admin key's write outside a personal scope reaches the other members' prompts, as connector text
 * does; the local key is the operator's own CLI. */
function sharesAsMember(actor: Actor, scope: string | null): boolean {
  return actor.role !== 'admin' && actor.localKey !== true && !isPersonalScope(scope);
}

/** Why a write is held: the check's match, the connector's rule, or both; null when neither. */
function holdReason(detection: InstructionDetection, rule: ScreenInput['rule']): string | null {
  const reasons = [
    ...(detection.flagged ? [detection.reason ?? 'unknown'] : []),
    ...(rule ? [rule.reason] : []),
  ];
  return reasons.length > 0 ? reasons.join('; ') : null;
}
