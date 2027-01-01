// Which rows an ambient load and a summary drill-down admit, as plain data: a store on a worker
// thread applies the same rule the caller would, since a function cannot cross a thread.
import {
  COMPACTION_MEMORY_TAG,
  isRecallOnly,
  isRulePin,
  USER_MESSAGE_TAG,
  USER_RULE_TAG,
  type MemoryEntry,
} from '../memory/entry.js';
import { isWorthSurfacing } from '../memory/memory-quality.js';
import {
  classifyOriginProject,
  isNamesakeCopy,
  isSharedCopy,
  projectId,
  projectNames,
  readsOwnStore,
  type ProjectRef,
} from './project-identity.js';
import { comesByPublicRule, passesScopeFilterForRecall, scopeGranted } from './recall-scope.js';
import { isSessionDigestRow } from '../session/session-digest-row.js';
import { detectSecret } from '../util/secret-detect.js';
import { isSuperseded } from '../memory/liveness.js';

/** The rows an ambient read admits. */
export interface AmbientAdmission {
  /**
   * A secret-flagged row passes only inside this project, and another project's row only with
   * `includeCrossProject`.
   */
  readonly currentProject: ProjectRef;
  readonly includeCrossProject: boolean;
  /** Envelope scope asked for by name; absent applies recall's default deny. */
  readonly exactScope?: string;
  /** The reader's personal scope, which the default deny admits. */
  readonly ownScope?: string;
  /** Restricted scopes the default deny also admits: the project's team scope on a context read. */
  readonly grants?: readonly string[];
  /** The reader's session, whose own compaction items are left out. */
  readonly ownSessionId?: string;
  /** Leaves out the unpinned notes saved from `ownSessionId`, whose chat still holds the words. */
  readonly ownNotesOut?: boolean;
  /** The session of a shown or omitted transcript handoff: it stands for the closing message its
   * digest rows hold, so that session's digest stays out. */
  readonly handoffSessionId?: string;
  /** Rows carrying any of these tags stay out; the prompt hook sets it from `pinnedInject.excludeTags`. */
  readonly excludeTags?: readonly string[];
}

/**
 * Why an ambient load leaves a row out: `admission` refused it, or it passed but is neither pinned
 * nor worth showing.
 */
export type AmbientRefusalReason = 'admission' | 'quality';

/** The rows a summary drill-down reads: recall's scope rule plus an exact grant, and with `project`
 * set, no row of another project. */
export interface DescendantAdmission {
  /** The reader's personal scope, which the default deny admits. */
  readonly ownScope?: string;
  /** Restricted scopes the reader holds a grant on; a personal scope never opens by grant. */
  readonly grants?: readonly string[];
  readonly project?: ProjectRef;
}

/** Whether `row` is the project's own or belongs to no project. */
export function inProject(
  row: Pick<MemoryEntry, 'source' | 'parents' | 'originProject'>,
  project: ProjectRef,
): boolean {
  if (readsOwnStore(project) && !isSharedCopy(row)) return true;
  return (
    !isNamesakeCopy(row, project) &&
    classifyOriginProject(row.originProject, project) !== 'cross-project'
  );
}

/** Whether a recall may show `e`; with no project named, every project's rows pass. */
export function recallProjectAdmits(e: MemoryEntry, project: ProjectRef | undefined): boolean {
  return project === undefined || comesByPublicRule(e) || inProject(e, project);
}

/** The secret half of the ambient policy alone: a flagged row is admitted only inside its owning
 * project. */
export function ambientSecretAdmit(e: MemoryEntry, currentProject: ProjectRef): boolean {
  if (!detectSecret(e).flagged) return true;
  const origin = e.originProject;
  if (origin === undefined || origin === null || origin === '') return false;
  return projectNames(currentProject).includes(origin);
}

export function isHandoffDigest(e: MemoryEntry, a: AmbientAdmission): boolean {
  return (
    a.handoffSessionId !== undefined &&
    e.sourceSessionId === a.handoffSessionId &&
    isSessionDigestRow(e)
  );
}

/** The ambient envelope contextGet's pools and the two-store search share: handoff digest,
 * secret, scope, origin. */
export function ambientEnvelopeAdmits(e: MemoryEntry, a: AmbientAdmission): boolean {
  if (isHandoffDigest(e, a)) return false;
  if (!ambientSecretAdmit(e, a.currentProject)) return false;
  if (!passesScopeFilterForRecall(e.scope ?? null, a.exactScope, a.ownScope, a.grants)) {
    return false;
  }
  return (
    a.includeCrossProject ||
    (inProject(e, a.currentProject) && !isTaughtElsewhere(e, a.currentProject))
  );
}

/** In no project `inProject` passes each origin, so a rule typed in a project is held out here. */
function isTaughtElsewhere(e: MemoryEntry, currentProject: ProjectRef): boolean {
  return projectId(currentProject) === '' && !!e.originProject && e.tags.includes(USER_RULE_TAG);
}

// The cheap checks go before the envelope, which regex-scans content for secrets.
export function ambientAdmits(e: MemoryEntry, a: AmbientAdmission): boolean {
  return (
    !isSuperseded(e) &&
    !isOwnCompactionItem(e, a.ownSessionId) &&
    !(a.ownNotesOut && isOwnNote(e, a.ownSessionId)) &&
    !hasExcludedTag(e, a.excludeTags) &&
    ambientEnvelopeAdmits(e, a)
  );
}

/** Why an ambient load leaves `e` out, or null when it keeps it. */
export function ambientRefusal(e: MemoryEntry, a: AmbientAdmission): AmbientRefusalReason | null {
  if (!ambientAdmits(e, a)) return 'admission';
  return e.pinned || (isWorthSurfacing(e) && !isRecallOnly(e)) ? null : 'quality';
}

export function descendantAdmits(
  row: Pick<MemoryEntry, 'scope' | 'originProject'>,
  a: DescendantAdmission,
): boolean {
  const scope = row.scope ?? null;
  return (
    (scopeGranted(a.grants, scope) || passesScopeFilterForRecall(scope, undefined, a.ownScope)) &&
    (!a.project || classifyOriginProject(row.originProject, a.project) !== 'cross-project')
  );
}

// A rule pin outlives the summary that carried it, so its own session sees it after a later compaction.
function isOwnCompactionItem(e: MemoryEntry, ownSessionId: string | undefined): boolean {
  return (
    !!ownSessionId &&
    e.sourceSessionId === ownSessionId &&
    e.tags.includes(COMPACTION_MEMORY_TAG) &&
    !isRulePin(e)
  );
}

function isOwnNote(e: MemoryEntry, ownSessionId: string | undefined): boolean {
  return (
    !!ownSessionId &&
    e.sourceSessionId === ownSessionId &&
    !e.pinned &&
    // Only a correction of a captured note is verified, and its words are new to the chat.
    e.confidence !== 'verified' &&
    // Tags too: a copy in the global store has a source of its own.
    (e.source === 'capture' || e.tags.includes('captured') || e.tags.includes(USER_MESSAGE_TAG))
  );
}

function hasExcludedTag(e: MemoryEntry, excludeTags: readonly string[] | undefined): boolean {
  return excludeTags !== undefined && excludeTags.some((tag) => e.tags.includes(tag));
}
