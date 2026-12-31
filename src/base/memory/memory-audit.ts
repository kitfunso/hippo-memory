// The memory-quality audit rules: pure functions of a row, so any store can be audited by them.
import { canAutoDelete, isKeptForGood, staysForReview } from './keep-rules.js';
import type { MemoryEntry } from './entry.js';
import {
  automaticDefect,
  BUNDLE_HEADER,
  isAutomaticEntry,
  isCertainReason,
  isFragment,
  isReleaseCommitNoise,
  isShortAndUnspecific,
  MIN_MEMORY_CHARS,
  MIN_SUBSTANTIVE_WORDS,
  storedDefect,
  substantiveWordCount,
  type AutomaticMemoryDefect,
} from './memory-quality.js';
import { heldTexts } from '../util/same-text.js';
import { isSuperseded } from './liveness.js';
import { parseMemoryId, type MemoryId } from './memory-id.js';

export type AuditSeverity = 'warning' | 'error';

export interface AuditIssue {
  memoryId: MemoryId;
  content: string;
  severity: AuditSeverity;
  reason: string;
}

export interface AuditResult {
  total: number;
  issues: AuditIssue[];
  clean: number;
}

export function auditMemory(entry: MemoryEntry, backsObject = false): AuditIssue | null {
  if (staysForReview(entry)) return null;
  const issue = classifyMemory(entry);
  // Error means "auto-remove"; a person's note and a stale, pinned, raw, kept-for-good or object-backing
  // row are never auto-removed, so they can only warn.
  const typed = !isAutomaticEntry(entry);
  const stale = entry.confidence === 'stale';
  if (issue?.severity === 'error' && (typed || stale || !canAutoDelete(entry) || backsObject)) {
    const why = entry.pinned
      ? 'pinned'
      : entry.kind === 'raw'
        ? 'raw'
        : backsObject
          ? 'backs an object'
          : typed
            ? "a person's note"
            : stale
              ? 'out of date'
              : 'keep rule';
    return { ...issue, severity: 'warning', reason: `${issue.reason} (${why}, kept)` };
  }
  return issue;
}

type Defect = Pick<AuditIssue, 'severity' | 'reason'>;

/** Text this short is an error, not a weak memory. */
const TRIVIAL_CHARS = 3;

function classifyMemory(entry: MemoryEntry): AuditIssue | null {
  const content = entry.content.trim();
  const defect = formDefect(content) ?? vaguenessDefect(entry, content);
  return defect === null ? null : { memoryId: parseMemoryId(entry.id), content, ...defect };
}

function formDefect(content: string): Defect | null {
  if (content.length < TRIVIAL_CHARS) {
    return { severity: 'error', reason: `too short (< ${TRIVIAL_CHARS} chars)` };
  }

  if (content.length < MIN_MEMORY_CHARS) {
    return { severity: 'error', reason: `too short (< ${MIN_MEMORY_CHARS} chars)` };
  }

  if (isReleaseCommitNoise(content)) {
    return { severity: 'error', reason: 'release/commit noise, not a useful memory' };
  }

  if (isFragment(content)) {
    return { severity: 'warning', reason: 'sentence fragment — lacks context' };
  }
  return null;
}

function vaguenessDefect(entry: MemoryEntry, content: string): Defect | null {
  const substantive = substantiveWordCount(content);
  if (substantive < MIN_SUBSTANTIVE_WORDS) {
    return { severity: 'warning', reason: `only ${substantive} substantive word(s) — too vague` };
  }

  if (isShortAndUnspecific(content)) {
    return { severity: 'warning', reason: 'no specific details (names, paths, numbers, code)' };
  }

  const reason = automaticDefect(entry);
  if (reason !== null) {
    return { severity: 'warning', reason: `automatic memory defect: ${reason}` };
  }

  return null;
}

/** `backing`: ids of memories that back an object (store.memoriesBackingObjects). */
export function auditMemories(entries: MemoryEntry[], backing: ReadonlySet<string>): AuditResult {
  const issues: AuditIssue[] = [];
  for (const entry of entries) {
    const issue = auditMemory(entry, backing.has(entry.id));
    if (issue) issues.push(issue);
  }
  return {
    total: entries.length,
    issues,
    clean: entries.length - issues.length,
  };
}

/** Which rows quality repair keeps whatever their defect; data, so a store on a worker thread
 * applies it in its own write. */
export interface RepairProtection {
  /** A person's pin, kept as 'pinned'. */
  readonly pinned: boolean;
  /** A raw receipt, kept as 'raw receipt'. */
  readonly raw: boolean;
  /** A note kept for good (canAutoDelete refuses it), kept as 'trusted imported note'. */
  readonly trusted: boolean;
  /** A row an object names, whose link repair could not restore, kept as 'backs an object'. */
  readonly objectBacked: boolean;
}

/** What quality repair keeps whatever the defect: a person's pin, a raw receipt, a trusted
 * imported note, and a row an object names, since the object's link could not be restored. */
export const PROTECTED_ROWS: RepairProtection = {
  pinned: true,
  raw: true,
  trusted: true,
  objectBacked: true,
};

/** Why repair must keep `entry` under `protection`, or undefined to let it go. */
export function repairKeeps(
  entry: MemoryEntry,
  backsObject: boolean,
  protection: RepairProtection,
): string | undefined {
  if (protection.pinned && entry.pinned) return 'pinned';
  if (protection.raw && entry.kind === 'raw') return 'raw receipt';
  if (protection.trusted && isKeptForGood(entry)) return 'trusted imported note';
  if (protection.objectBacked && backsObject) return 'backs an object';
  return undefined;
}

/** A defect quality repair acts on: a certain one sets the row aside, any other asks a person to
 * review it. */
export interface RepairDefect {
  readonly reason: string;
  readonly disposition: 'set-aside' | 'review';
}

/** The rows quality repair judges: a superseded or archived row is already out of recall, and a
 * held row waits for a person. */
export function isRepairCandidate(entry: MemoryEntry): boolean {
  return !isSuperseded(entry) && entry.kind !== 'archived' && !staysForReview(entry);
}

function structured(entry: MemoryEntry): boolean {
  return (
    entry.traceOutcome !== null ||
    entry.tags.includes('session-digest') ||
    entry.source === 'auto-promote'
  );
}

/** A parent that is gone says nothing about who wrote it, so it counts as a person's. */
function fromAutomaticParents(
  entry: MemoryEntry,
  parents: ReadonlyMap<string, MemoryEntry>,
): boolean {
  return (
    entry.parents.length > 0 &&
    entry.parents.every((id) => {
      const parent = parents.get(id);
      return parent !== undefined && isAutomaticEntry(parent);
    })
  );
}

/** The defect quality repair finds in `entry`, or null; `parents` holds whichever of its parents
 * the store still has, live or dormant. */
export function repairDefect(
  entry: MemoryEntry,
  parents: ReadonlyMap<string, MemoryEntry>,
): RepairDefect | null {
  if (structured(entry) || !isAutomaticEntry(entry)) return null;
  // Only a bundle header marks parts; a refined row keeps its lead line, so it is judged whole.
  if (!BUNDLE_HEADER.test(entry.content)) {
    const reason = storedDefect(entry.content);
    return reason === null
      ? null
      : { reason, disposition: isCertainReason(reason) ? 'set-aside' : 'review' };
  }
  const texts = heldTexts({ ...entry, source: 'consolidation' });
  if (texts.length === 0) {
    return { reason: 'derived bundle has no safely parsed constituents', disposition: 'review' };
  }
  const reasons = texts
    .map(storedDefect)
    .filter((reason): reason is AutomaticMemoryDefect => reason !== null);
  if (reasons.length === 0) return null;
  const certain =
    reasons.length === texts.length &&
    reasons.every(isCertainReason) &&
    fromAutomaticParents(entry, parents);
  return {
    reason: `derived constituents: ${[...new Set(reasons)].join('; ')}`,
    disposition: certain ? 'set-aside' : 'review',
  };
}

/** The defect a store too old to repair can only report: an automatic row's text alone, for a
 * person to review. */
export function previewDefect(
  row: Parameters<typeof isAutomaticEntry>[0],
): AutomaticMemoryDefect | null {
  return isAutomaticEntry(row) ? storedDefect(row.content) : null;
}
