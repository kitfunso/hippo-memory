import { RECALL_ONLY_TAGS as recallOnlyTags, type MemoryEntry } from '../base/memory/entry.js';
import { entryAfterOutcome as outcomeAt } from '../base/memory/keep-rules.js';
import { PRODUCTION_STRENGTH, withLossAversion } from '../base/memory/strength.js';
import {
  tallyAmbientEntries as tallyAmbientAt,
  type AmbientTallies,
} from '../base/memory/ambient.js';
import { evalNow, evalSwitches } from '../infra/eval-switches.js';
export type {
  ApiKeyListItem,
  ApiKeyListRow,
  ListApiKeysOptions,
  NewApiKey,
} from '../base/ports/store/keys.js';
export type {
  ApiKeyRecord,
  AppendAuditOptions,
  AuditEvent,
  ActiveGoals,
  GetActiveGoalsOptions,
  Goal,
  RetrievalPolicy,
  ClassResolution,
  PlanningFallacyEvidence,
  PredictionBaserate,
  OriginFilter,
  ContinuityKey,
  DormantSnapshot,
  EntryCursor,
  EntryPage,
} from '../base/ports/store/types.js';
export type {
  GoalRecallLogRow,
  RecallTraceInput,
  StrengthenOptions,
} from '../base/ports/store/recall-writes.js';
export type {
  RecallScopeFilter,
  VectorCandidateSpec,
  EmbeddingIndexState,
  StoredPart,
  StoredParts,
} from '../base/ports/store/vectors.js';
export type {
  AmbientCandidates,
  AmbientLoadResult,
  AmbientRefusal,
  AmbientRecallRequest,
  ContextCandidateFilter,
  RecentOrigins,
  AmbientStoreFilter,
} from '../base/ports/store/context-reads.js';
export type {
  FailureEvent,
  FailureOutcome,
  RejectedValueRow,
  FailureSummary,
  AppliedRejection,
  LiftedRejection,
  Rejection,
  RejectionSource,
} from '../base/ports/store/rejections.js';

// The hippo-memory/store-kit subpath: the contract for a second HippoStore (port types, row types,
// hippo.db's rule helpers), so a store built on it applies hippo.db's rules with the same code.

// An add-on serves from another database by passing serve() its own HippoStore; sqliteStore names
// hippo.db's, which the composition roots open as their default store, and initStore sets up a
// hippo.db folder.
export {
  publishedDefaultStore as sqliteStore,
  publishedInitStore as initStore,
  decodeVector,
  EMBEDDING_MODEL_META_KEY,
  encodeVector,
  rankVectorRows,
  type VectorMatch,
  type VectorRow,
  OTHER_STORE_MARKER,
} from '../surface/open-store.js';
export { runStoreConformance, type ConformanceRunner } from './store-conformance.js';
export {
  hasGroup,
  OPTIONAL_GROUPS,
  requireGroup,
  type RequiredStore,
  type AmbientCandidateRequest,
  type AskAnswer,
  type AskAnswerInput,
  type AskListQuery,
  type Asks,
  type AudienceKeyMint,
  type CallerItemsSaved,
  type CardCreate,
  type Cards,
  type Compactions,
  type Conflicts,
  type ContextReads,
  type Dormant,
  type DormantRestoreRequest,
  type EntryRemoval,
  type EntryTarget,
  type EntryWrite,
  type EntryWrites,
  type FailureLog,
  type Goals,
  type HippoStore,
  type KeyListQuery,
  type KeyMint,
  type KeyRevoke,
  type KeyWrites,
  type LastRecall,
  type LastRecallWrites,
  type OptionalGroup,
  type OutcomeWrite,
  type RawArchive,
  type RemovedAlongside,
  type RemovedRows,
  type UndoneReplacement,
  type RowRemovalWrite,
  type RecallSearchArgs,
  type RecallWrites,
  type RejectionCheck,
  type Rejections,
  type Reports,
  type SelfKeyMint,
  type Sessions,
  type StoreGroup,
  type StoreGroups,
  type SupersedeWrite,
  type VectorReads,
  type VectorBackfillQuery,
  type VectorRowWrite,
  type VectorWrite,
  type VectorWriteResult,
  type VectorWrites,
  type WorkingMemoryFilter,
  type WorkingMemoryPush,
} from '../base/ports/store-index.js';
// An add-on store's entry writes apply an outcome, guard tombstones and check reach exactly as
// hippo.db does.
/** `entry` after one good or bad outcome, scored at `rules.now` (default: the eval clock), so a
 * second store with its own clock scores as hippo.db does. */
export function entryAfterOutcome(
  entry: MemoryEntry,
  good: boolean,
  rules: { lossAversionRatio?: number; now?: Date } = {},
): MemoryEntry {
  return outcomeAt(
    entry,
    good,
    rules.now ?? evalNow(),
    withLossAversion(PRODUCTION_STRENGTH, rules.lossAversionRatio),
  );
}
export {
  normalizeValueForRejection,
  rejectionDigest,
  rowDigests,
  tombstoneDigest,
} from '../base/records/rejection-digest.js';
// An add-on store marks a deleted note and asks about a text by hippo.db's rule, so it holds only the
// lookup of the marks and the comparison of the times.
export {
  deletedForms,
  markOf,
  MAX_FORM_WORDS,
  MAX_FORMS,
  placeOf,
  placesOf,
  wordCount,
  wordRuns,
} from '../base/records/forgotten-value.js';
// An add-on's rejections find the texts a sleep-merged row holds with hippo.db's rule, and its row
// writes keep hippo.db's duplicate hash.
export { duplicateHash, heldTexts, identityText } from '../base/util/same-text.js';
// An add-on's removals take a source's text out of the merged rows above it by hippo.db's rule; a
// dormant row holds its memory in the wire form.
export {
  isFactEdit,
  isPersonsRow,
  undoMerges,
  type MergeUndo,
  type SourceRemoval,
} from '../base/records/merge-undo.js';
export { fromWire, toWire, type MemoryWire } from '../base/memory/memory-wire.js';
// An add-on store stamps (`isoInstant(stamp) ?? stamp`), searches and windows its rows as hippo.db
// does, so both return the same rows in the same order.
export { isoInstant, sortableStamp } from '../base/memory/created-stamp.js';
export { cjkIndexTerms, partitionCjkTerms } from '../base/util/tokenize.js';
export { interleaveRows } from '../base/util/interleave.js';
// An add-on store's recall search filters by project with hippo.db's own SQL.
export { recallProjectSql } from '../surface/open-store.js';
export { splitLikeTerms } from '../store/rules/like-terms.js';
export {
  LIKE_WINDOW_ROWS,
  LIKE_WINDOW_TERMS,
  SCHEMA_FIT_WINDOW_ROWS,
} from '../store/rules/windows.js';
export { auditRowsRead } from '../base/ports/store/audit.js';
export { RawAppendOnlyError } from '../base/errors/raw-append-only.js';
export { DeliveryHeldError } from '../base/errors/delivery-held.js';
/** The tags that keep an unpinned row out of ambient context; a list, so a new tag changes no
 * public type. */
export const RECALL_ONLY_TAGS: readonly string[] = Object.freeze([...recallOnlyTags]);
// An add-on's quality repair keeps the rows hippo.db's does.
export { PROTECTED_ROWS, repairKeeps, type RepairProtection } from '../base/memory/memory-audit.js';
export { staysForReview } from '../base/memory/keep-rules.js';
/** True for an imported agent note, which its own file keeps; false for a superseded row. */
export { isKeptForGood } from '../base/memory/keep-rules.js';
export { RejectedValueError } from '../base/errors/api-errors.js';
export {
  assertWriteRight,
  canReadScope,
  ownScopeTouches,
  readerMayChange,
  readerReaches,
  targetReader,
  type ScopeActor,
  type ScopeReader,
  type WrittenRow,
  passesScopeFilterForRecall,
  RECALL_DEFAULT_DENY_SCOPES,
} from '../base/scope/recall-scope.js';
export type { KeysetPosition } from '../base/util/keyset.js';
// The types HippoStore's methods take and return, so an add-on store can implement them from this
// subpath.
export type { ContinuityBlock } from '../api/recall/types.js';
export type { MemoryEntry } from '../base/memory/entry.js';
export type {
  SessionEvent,
  TaskSnapshot,
  HandoffFilter,
  SessionEndHandoffRequest,
  SessionEventInput,
  SnapshotInput,
  WorkingMemoryItem,
} from '../base/ports/store/sessions.js';
export type { HandoffOutcome, SessionHandoff } from '../base/session/handoff.js';
// The types the Sessions, Cards, Asks, Goals, Conflicts, Dormant and Reports groups take and return.
export type { Card, CardComment, CardRun, CardStatus } from '../base/records/card.js';
export type { CardDetail } from '../base/ports/store/cards.js';
export type { Ask, AskCreate, AskKind, AskReply, AskStatus } from '../base/records/ask.js';
export type { CompleteGoalOptions, PushGoalOptions } from '../base/ports/store/goals.js';
export type {
  ConflictListQuery,
  ConflictMember,
  ConflictResolution,
  ConflictRow,
  ConflictRowPage,
  ConflictSide,
  LoserFate,
  MemoryConflict,
} from '../base/ports/store/conflicts.js';
export type {
  DormantMemory,
  DormantRestoreOutcome,
  ListDormantOptions,
} from '../base/ports/store/dormant.js';
export type { CallerItems, CompactionStart } from '../base/ports/store/capture.js';
export type {
  CorrectionLink,
  EntryFilter,
  PageRequest,
  RawProvenance,
  StatusCounts,
  StrengthTallies,
  LegacyStats,
} from '../base/ports/store/reports.js';
export type { TokenSummary, TokenUse } from '../base/ports/store/ledger.js';
export {
  readDeliveryEvidence,
  type BetterSqliteReadHandle,
  type LedgerReadHandle,
} from '../surface/open-store.js';
export {
  assembleDeliveryEvidence,
  type DeliveredId,
  type DeliveryCandidateRecord,
  type DeliveryConfirmation,
  type DeliveryEventRecord,
  type DeliveryEvidence,
  type DeliveryEvidenceOptions,
  type DeliveryGap,
  type DeliveryToolFailure,
  type DeliveryTurn,
  type SessionLink,
} from '../base/session/delivery-evidence.js';
export {
  attributeOutcome,
  type Application,
  type Attribution,
  type AttributionReason,
  type DroppedReason,
  type Label,
  type OutcomeEvidence,
  type OutcomeSignal,
  type UnknownReason,
} from '../base/session/outcome-evidence.js';
export type { AmbientTallies } from '../base/memory/ambient.js';
export type { PhysicsParticle } from '../base/rank/physics.js';
// An add-on ranks its own particles by physics with hippo.db's code, by passing its store and root
// in the options.
export { physicsSearch } from './folder-search.js';
export { StoreBusyError } from '../base/ports/store.js';
// A port method that can read every tenant takes ALL_TENANTS there, so an add-on store tells it
// from a missed tenant.
export { ALL_TENANTS, type TenantId } from '../base/util/tenant.js';
// An add-on store encodes, decodes and ranks vectors and particles with hippo.db's own code, and
// drops the index by its rule, so an add-on store and hippo.db keep the same bytes and return the
// same ids in the same order.
export { bufferToFloat32, float32ToBuffer } from '../base/util/vector-codec.js';
export { replacesIndex } from '../base/embeddings/index-identity.js';
// An add-on's ContextReads applies hippo.db's scope, secret, tally and rarest-term rules with the
// same code. An add-on's ambientCandidates and summaryWithDescendants admit rows by hippo.db's
// rule. A store that ignores `admit.excludeTags` or `recall.excludeTags` gets only core's after-load
// filter, so its recent-N or recall pool can come short.
export {
  ambientRefusal,
  descendantAdmits,
  type AmbientAdmission,
  type AmbientRefusalReason,
  type DescendantAdmission,
} from '../base/scope/read-admission.js';
export { SECRET_TAGS } from '../base/util/secret-detect.js';
/** An add-on's ambient tallies, scored as hippo.db's are under the environment's eval switches. */
export function tallyAmbientEntries(entries: readonly MemoryEntry[], now?: Date): AmbientTallies {
  return tallyAmbientAt(entries, now ?? evalNow(), evalSwitches().strength);
}
// A second store reads and writes the typed objects with hippo.db's columns, versions and audit rows.
export {
  rowSpec as objectRowSpec,
  insertSpec as objectInsertSpec,
  objectTable,
  isVersioned as isVersionedKind,
  type RowByKind as ObjectRowByKind,
} from '../store/rules/object-rows.js';
export {
  objectCreateAudit,
  objectSupersedeAudit,
  objectCloseAudit,
  incidentOpenAudit,
  incidentResolveAudit,
  type ObjectAudit,
} from '../store/rules/object-audits.js';
export { predictionBaserateOf, type ClosedEstimate } from '../store/rules/prediction-baserate.js';
export { VALID_CLOSURE_STATES } from '../base/records/prediction.js';
export { markStale, SUPERSEDED_TAG } from '../base/memory/stale-mark.js';
export type {
  ObjectKind,
  SavableKind,
  ObjectByKind,
  ObjectRefusal,
} from '../base/records/object-types.js';
export type {
  ObjectSave,
  ObjectClose,
  IncidentOpen,
  IncidentOpenRefusal,
  IncidentResolve,
  SaveRefusal,
  Prediction,
  PredictionSave,
  PredictionClose,
  PredictionListQuery,
} from '../base/ports/store/objects.js';
// An add-on's graphReads.graphDelta plans the rebuild's ops from its stored rows by hippo.db's
// rule.
export { diffGraph, type StoredGraph } from '../store/rules/graph-delta.js';
// An add-on's graph reads batch ids as hippo.db's do.
export { GRAPH_ID_BATCH } from '../base/ports/store/graph.js';
export { ftsTermParts, rarestFtsQuery } from '../base/rank/prompt-recall.js';
// store copy --db writes the marker into the other store's folder.
// An add-on that serves a team store checks the flag before it starts.
export { type HippoConfig } from '../base/config/config.js';
export { isSharedStore, loadConfig } from '../host/config-file.js';
// A Context carries its store's config, so an integrator that builds one loads it here.
