import { isAgentWorded } from '../../base/memory/agent-words.js';
import { MemoryEntry } from '../../base/memory/entry.js';
import type { DecayBasis, StrengthModel } from '../../base/memory/strength.js';
import type { HippoConfig } from '../../base/config/config.js';
import { errorFields, errorMessage, log, type LogFields } from '../../base/util/log.js';
import { NO_MERGE_TAGS } from '../sharing/share.js';
import type { DormantMove, StrengthRefresh } from '../../base/ports/store/consolidation.js';
import type { StoreWith } from '../../base/ports/store.js';
import type { SleepRows, Survivors } from './survivors.js';
import type { TombstoneChecks } from './tombstones.js';
import type { ConsolidateEvent } from './events.js';

/** A pass that threw and was skipped; the sleep carries on without it. */
export interface PhaseFailure {
  phase: string;
  message: string;
  fields: LogFields;
}

export interface ConsolidationResult {
  decayed: number;
  removed: number;
  /** Faded memories moved to the dormant store instead of deleted (config `dormant.enabled`;
   *  sqlite/dormant/dormant.ts). Always 0 when that is off. */
  dormant: number;
  /** Dormant memories deleted for good this sleep because they outlived `dormant.retentionDays`
   * without a restore. */
  dormantExpired: number;
  merged: number;
  semanticCreated: number;
  replayed: number;
  promotedTraces: number;
  /** Sessions skipped because their events span two derivation scopes. */
  tracesSkippedMixedScope: number;
  /** Episodic memories extraction could read. A dry run counts every one, marked sources included;
   * a sleep that may call a model leaves out those held by `extractionHeld`. */
  extractionCandidates: number;
  /** Sources left out because extraction found nothing in their current text less than 30 days
   * ago. Always 0 when no model may run, as no mark is read then. */
  extractionHeld: number;
  extracted: number;
  dagCandidateClusters: number;
  dagSummariesCreated: number;
  // Failed and zero-child counts are first-class so callers (CLI eval, HTTP /v1/sleep) see
  // structured data, not a parsed line.
  summariesRebuilt: number;
  summariesRebuildFailed: number;
  summariesZeroChildSkipped: number;
  // Hardening pass: tombstone-refused rebuilds are split out of `rebuilt` so the stat does not
  // absorb refusals (metadata is still applied and dirty cleared; counters only, see
  // applyRebuildResult's return contract).
  summariesRebuildRefused: number;
  summariesRebuildCapped: boolean;
  /** Dirty summaries left out because their rebuild failed three times in a row and the hold has
   * not ended; they stay dirty and are not in `summariesRebuildFailed`. */
  summariesRebuildHeld: number;
  entityProfilesCreated: number;
  dryRun: boolean;
  /** What the run did, in order; the CLI and /v1/sleep render each event as a line. */
  events: ConsolidateEvent[];
  /** Passes that failed and were skipped, with the error's log fields, for a caller that drops
   * `events`. */
  phaseFailures: PhaseFailure[];
  physicsSimulated: number;
  /** Ids the decay pass removes (or would remove, under dryRun). */
  removedIds?: string[];
  /** Summaries that kept their id and got new text. */
  rebuiltIds?: string[];
}

export const REPLAY_COUNT_DEFAULT = 5;

/** Whether no pass makes a new note of this one: a note made of the agent's own words would have a
 * file. */
export function keptAsWritten(entry: MemoryEntry): boolean {
  return isAgentWorded(entry) || entry.tags.some((tag) => NO_MERGE_TAGS.has(tag));
}

/** The person can still ask to keep the chat private, and a note made of this one would stay. */
export function inOpenChat(
  { openChats }: Pick<SleepRun, 'openChats'>,
  entry: MemoryEntry,
): boolean {
  return entry.sourceSessionId !== null && openChats.has(entry.sourceSessionId);
}

/** The store a consolidation runs on: its own group, the learning group extraction writes
 * through, the lesson and audit writes its passes make, and the particles physics moves. */
export type ConsolidationStore = StoreWith<
  'consolidation' | 'learning' | 'lessonWrites' | 'auditMaintenance' | 'vectors',
  'connectorWrites' | 'quarantine'
>;

/**
 * State every sleep stage reads or appends to; the pending lists are flushed at the end, each of
 * `units` whole in one transaction.
 */
export interface SleepRun {
  /** The caller's tenant, whose completed sessions become traces. */
  tenantId: string;
  store: ConsolidationStore;
  now: Date;
  dryRun: boolean;
  config: HippoConfig;
  decayOpts: DecayBasis;
  /** The model every strength this run reads is scored by. */
  strength: StrengthModel;
  result: ConsolidationResult;
  rows: SleepRows;
  retirable: (entry: MemoryEntry) => boolean;
  /**
   * Auto-promote (1.4) and merge (3) write deterministic content through the guard's bypass, so
   * both check tombstones here first.
   */
  tombstones: TombstoneChecks;
  survivors: Survivors;
  openChats: ReadonlySet<string>;
  pendingRefreshes: StrengthRefresh[];
  pendingWrites: MemoryEntry[];
  pendingDeletes: string[];
  pendingDormant: DormantMove[];
  /** The DAG parent of each loaded row that has one, for the flush's family units. */
  parentOf: Map<string, string>;
  units: string[][];
}

export function newConsolidationResult(dryRun: boolean): ConsolidationResult {
  return {
    decayed: 0,
    removed: 0,
    dormant: 0,
    dormantExpired: 0,
    merged: 0,
    semanticCreated: 0,
    replayed: 0,
    promotedTraces: 0,
    tracesSkippedMixedScope: 0,
    extractionCandidates: 0,
    extractionHeld: 0,
    extracted: 0,
    dagCandidateClusters: 0,
    dagSummariesCreated: 0,
    summariesRebuilt: 0,
    summariesRebuildFailed: 0,
    summariesZeroChildSkipped: 0,
    summariesRebuildRefused: 0,
    summariesRebuildCapped: false,
    summariesRebuildHeld: 0,
    entityProfilesCreated: 0,
    dryRun,
    events: [],
    phaseFailures: [],
    physicsSimulated: 0,
  };
}

/** Logs the failure with its stack, keeps it in the result for callers that run the sleep
 * elsewhere, and adds the event the sleep report shows. */
export function recordPhaseFailure<E>(result: ConsolidationResult, phase: string, error: E): void {
  const failure = {
    phase,
    message: errorMessage(error),
    fields: errorFields(error),
  };
  result.phaseFailures.push(failure);
  result.events.push({ kind: 'phaseSkipped', phase, message: failure.message });
  log.warn(
    `consolidate: ${phase} pass failed and was skipped: ${failure.message}`,
    errorFields(error),
  );
}

/** Logs each phase failure a consolidation result carries, for a caller that ran it out of
 * sight. */
export function logPhaseFailures(result: ConsolidationResult): void {
  for (const { phase, message, fields } of result.phaseFailures) {
    log.warn(`consolidate: ${phase} pass failed and was skipped: ${message}`, fields);
  }
}
