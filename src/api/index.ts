// Domain API layer: Context-taking functions that the CLI, the HTTP server and MCP all call, so the
// business logic lives in one place. The code lives in src/api/, one module per domain; this barrel
// keeps every import path that callers already use.

export {
  ApiError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../base/errors/api-errors.js';

// The recall-side scope predicates live in recall-scope.ts (leaf) so shared.ts can use them without
// an import cycle.
export {
  isPrivateScope,
  passesScopeFilterForRecall,
  passesCliRecallScopeFilter,
  ScopeForbiddenError,
} from '../base/scope/recall-scope.js';
export type {
  TokenSummary,
  TokenSurface,
  TokenSurfaceSummary,
} from '../base/ports/store/ledger.js';
export type { FailureSummary } from '../base/ports/store/rejections.js';

// classifyOriginProject lives in project-identity.ts (leaf) for the same reason.
export { classifyOriginProject } from '../base/scope/project-identity.js';

export {
  RecallContractError,
  adminActor,
  contextReach,
  ownerOrSubject,
  requireHostAdmin,
} from './types.js';
export type { Actor, Context, ContextReach, EntryContext, GlobalInReach } from './types.js';
export { remember, rememberUntrusted } from './memories/remember.js';
export type {
  ConnectorRememberOptions,
  GatedRememberOptions,
  RememberLocal,
  RememberOptions,
  RememberResult,
  RememberSkipped,
} from './memories/remember.js';
export { extractRememberedFacts, rememberLocally } from './memories/remember-local.js';
export type {
  FactExtraction,
  FactExtractionRequest,
  LocalRememberInput,
  LocalRememberOutcome,
  StartedWeak,
} from './memories/remember-local.js';
export type {
  CliCoreInspection,
  CliCoreQuery,
  CliCoreRanker,
  CliCoreRecall,
  ContinuityBlock,
  RecallBoostOptions,
  RecallFilterOptions,
  RecallHintOptions,
  RecallOptions,
  RecallResult,
  RecallResultItem,
  RecallSuppressionSummary,
  RecallTraceOptions,
  RecallWindowOptions,
  ShowRanking,
  ShownCliCore,
  ShownRanking,
  StoreRanking,
} from './recall/types.js';
export { retrieve, retrieveRanking } from './recall/recall.js';
export { retrieveWithCliCore } from './recall/request.js';
export { DEFAULT_ASSEMBLE_BUDGET, assemble } from './assemble.js';
export type {
  AssembleCost,
  AssembleOptions,
  AssembleResult,
  AssembledContextItem,
} from './assemble.js';
export { drillDown } from './objects/drill-down.js';
export type {
  DrillDownChild,
  DrillDownCost,
  DrillDownFailure,
  DrillDownOptions,
  DrillDownOutcome,
  DrillDownResult,
  DrillDownSummary,
} from './objects/drill-down.js';
export { outcome, outcomeForLastRecall } from './memories/outcome.js';
export type { OutcomeForLastRecallResult, OutcomeResult } from './memories/outcome.js';
export {
  forget,
  liftRejection,
  listRejections,
  reject,
  rejectOnHost,
  removalTarget,
  unreject,
} from './memories/forget.js';
export {
  AUTO_SHARE_MIN_SCORE,
  autoShareToGlobal,
  sharePeers,
  shareToGlobal,
  syncFromGlobal,
  transferScore,
} from './sharing.js';
export type { SharePeer } from './sharing.js';
export { memoryPin } from './memories/pin.js';
export type { ForgetResult, RejectOptions, RejectReport, RejectResult } from './memories/forget.js';
export type { AlsoRemoved, KeptCopy, RemovalReport } from './memories/removal.js';
export { chatCopiesOf } from './memories/forget-copies.js';
export type { ChatCopies, HoldingRow } from './memories/forget-copies.js';
export {
  conflictPages,
  conflictGet,
  conflictList,
  conflictListOpen,
  conflictResolve,
  sortedPairPages,
} from './memories/conflicts.js';
export type {
  ConflictPage,
  SortedPairPage,
  ConflictPageOptions,
  ResolveMemoryConflictOptions,
  ResolveMemoryConflictResult,
} from './memories/conflicts.js';
export {
  projectNameList,
  projectNameMerge,
  projectNameRepair,
  projectNameRepairOnce,
  projectSample,
} from './objects/projects.js';
export type {
  MergeProjectNamesOptions,
  MergeResult,
  ProjectCollision,
  ProjectFold,
  ProjectSummary,
  RepairResult,
} from './objects/projects.js';
export { rawArchive, promote, supersede, undoReplacement } from './memories/promote.js';
export type {
  ArchiveRawResult,
  PromoteResult,
  SupersedeOverrides,
  SupersedeResult,
  UndoReplacementResult,
} from './memories/promote.js';
export {
  DEFAULT_KEY_TTL_DAYS,
  MAX_TTL_DAYS,
  authCreate,
  authCreateSelf,
  authGrant,
  authKeyTenant,
  authListAllTenants,
  authListRows,
  authRevoke,
  authUngrant,
} from './auth/auth.js';
export type {
  AuthCreateOptions,
  AuthCreateResult,
  AuthCreateSelfOptions,
  AuthCreateSelfResult,
  AuthGrantResult,
  AuthRevokeResult,
} from './auth/auth.js';
export {
  auditList,
  auditPage,
  auditMemoryQuality,
  computeCutoff,
  auditPrune,
  auditRemoveErrors,
  memoryQualityRepair,
  memoryQualityRepairOnce,
} from './auth/audit.js';
export type {
  AuditListOptions,
  AuditPass,
  PruneAuditOptions,
  PruneAuditResult,
} from './auth/audit.js';
export type {
  ContextCost,
  ContextOptions,
  ContextResult,
  ContextResultEntry,
  ContinuityMode,
} from './context/context-types.js';
export { DEFAULT_CONTEXT_BUDGET, contextGet } from './context/context.js';
export { userRulesGet, type UserRulesOptions } from './context/user-rules-get.js';
export { NO_QUERY } from './context/context-plan.js';
export {
  contextProjectFor,
  recallProjectFor,
  type ProjectFacts,
} from './context/context-project.js';
export { failureSummary, recordTokens, tokenSummary } from './tokens.js';
export { dormantForget, isDormant, dormantList, dormantRestore } from './sleep/dormant.js';
export {
  quarantineApprove,
  quarantineEdit,
  quarantineList,
  quarantineMerge,
  quarantineReject,
} from './auth/quarantine.js';
export type {
  QuarantineEditResult,
  QuarantineListItem,
  QuarantineMergeResult,
} from './auth/quarantine.js';
export type { ReviewKind } from '../base/records/review-kind.js';
export { sleepWholeStore } from './sleep/sleep.js';
export type { SleepOptions, SleepResult } from './sleep/sleep.js';
export { goalComplete, goalList, goalPush, goalResume, goalSuspend } from './objects/goals.js';
export type { GoalPushOptions } from './objects/goals.js';
export { CLI_LEARN, MCP_LEARN, memoryInvalidate, learn } from './sleep/learn.js';
export type {
  InvalidationOptions,
  InvalidationResult,
  InvalidationTarget,
  LearnOptions,
  LearnProfile,
  LearnResult,
} from './sleep/learn.js';
export { REFINED_TAG } from '../base/memory/entry.js';
export { storeRefinement } from './memories/refine.js';
