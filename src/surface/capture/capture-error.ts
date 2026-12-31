// `hippo capture-error`, run by the Claude Code PostToolUseFailure hook: routine failures and
// repeats are not stored, because error memories decay slowly and would crowd out real lessons;
// what is stored stays `observed` until outcome feedback confirms it. Every failure, stored or not,
// goes to the failure log.
import type { ContextWith } from '../../api/types.js';
import type { InfraPorts } from '../../base/ports/infra.js';
import { CLI_ACTOR } from '../../base/scope/actor.js';
import { createMemory, ERROR_TAG, type MemoryEntry } from '../../base/memory/entry.js';
import { failureHash, failureSignature } from '../../base/records/failure-repeats.js';
import { lessonFromFailure, payloadString, type FailureReading } from './failure-reading.js';
import type { JsonValue } from '../../base/util/json.js';
import { blockHash, ID_SUFFIX_CHARS } from '../../base/util/token-text.js';
import { hasGroup } from '../../base/ports/store.js';
import { isGlobalStoreRoot } from '../../host/project-identity.js';
import type { CaptureErrorOutcome, FailureOutcome } from '../../base/ports/store/rejections.js';

/** The store a failure is logged and its lesson kept in, with that store's config. */
export type FailureTarget = Pick<
  ContextWith<'failureLog' | 'lessonWrites'>,
  'tenantId' | 'store' | 'config'
> & {
  readonly infra: Pick<InfraPorts, 'clock'>;
  /** The store's folder; the global store's lessons take ids of their own. */
  readonly hippoRoot?: string;
  /** Embeds a stored lesson off the hook's path; without it the row has no vector. */
  readonly embed?: (entry: MemoryEntry) => void;
  /** Whose lesson this is, when the store's own folder does not say. */
  readonly caller?: LessonCaller;
};

/**
 * Store a failure as an error memory unless it is routine or a repeat, and log it either way, even
 * when storing throws.
 */
export async function captureToolFailure(
  target: FailureTarget,
  payload: JsonValue,
  onLogged?: (failureId: number | null) => void,
): Promise<CaptureErrorOutcome> {
  const lesson = lessonFromFailure(payload);
  let outcome: FailureOutcome = 'store-failed';
  try {
    outcome =
      'skip' in lesson
        ? lesson.skip
        : await storeLesson(
            target,
            lesson.text,
            target.caller,
            payloadString(payload, 'session_id'),
          );
    return outcome;
  } finally {
    await logAndReport({ target, payload, lesson, outcome, onLogged });
  }
}

interface LogAndReportOptions {
  readonly target: FailureTarget;
  readonly payload: JsonValue;
  readonly lesson: FailureReading;
  readonly outcome: FailureOutcome;
  readonly onLogged: ((failureId: number | null) => void) | undefined;
}

/** Logs the failure, then tells the caller the row id, or null when the write threw; the throw
 * goes on. */
async function logAndReport({
  target,
  payload,
  lesson,
  outcome,
  onLogged,
}: LogAndReportOptions): Promise<void> {
  let id: number;
  try {
    id = await logFailure(target, payload, lesson, outcome);
  } catch (error) {
    onLogged?.(null);
    throw error;
  }
  onLogged?.(id);
}

function logFailure(
  { store, tenantId }: FailureTarget,
  payload: JsonValue,
  lesson: FailureReading,
  outcome: FailureOutcome,
): Promise<number> {
  const hash = (s: string | null): string | null => (s === null ? null : failureHash(s));
  return store.failureLog.record({
    tenantId,
    sessionId: payloadString(payload, 'session_id'),
    tool: payloadString(payload, 'tool_name'),
    outcome,
    rule: 'rule' in lesson ? lesson.rule : null,
    sigHash: hash(lesson.text),
    detailHash: hash(lesson.detail),
  });
}

/** Who sent a failure from another machine, or from a folder with no store: the audit actor, the
 * project its lesson and repeat check belong to, and the restricted scope its session read. */
export interface LessonCaller {
  actor: string;
  originProject: string;
  origins: readonly string[];
  scope: string | null;
}

/** A live row, or a dormant one that could still wake under `id`. */
async function idTaken(
  store: FailureTarget['store'],
  id: string,
  tenantId: string,
): Promise<boolean> {
  if ((await store.entriesByIds([id], tenantId)).length > 0) return true;
  if (!hasGroup(store, 'projectTags')) return false;
  return (await store.projectTags.dormantWhere({ tenantId, ids: [id] })).length > 0;
}

export async function storeLesson(
  { tenantId, store, config, infra, embed, hippoRoot }: FailureTarget,
  text: string,
  caller: LessonCaller | undefined,
  sessionId: string | null,
): Promise<'stored' | 'duplicate'> {
  const sig = failureSignature(text);
  // The same failure gives the same id, so two hooks at one moment write one row.
  // A global and a project store each get one, or a recall of both counts the two rows as one.
  const global = hippoRoot !== undefined && isGlobalStoreRoot(hippoRoot);
  const project = caller?.originProject ?? '';
  const key = JSON.stringify([tenantId, global, project, caller?.scope ?? '', sig]);
  const id = `mem_${blockHash(key).slice(0, ID_SUFFIX_CHARS)}`;
  // Read before the duplicate check: in the other order, a write between the two makes a second row.
  const taken = await idTaken(store, id, tenantId);
  const held = await store.lessonWrites.contentsWithTag(
    tenantId,
    'auto-captured',
    caller?.origins,
    caller?.scope,
  );
  if (held.some((content) => failureSignature(content) === sig)) return 'duplicate';
  const entry = createMemory(
    text,
    {
      tags: [ERROR_TAG, 'auto-captured'],
      source: 'tool-failure',
      confidence: 'observed',
      tenantId,
      scope: caller?.scope,
      sourceSessionId: sessionId,
      baseHalfLifeDays: config.defaultHalfLifeDays,
    },
    infra.clock(),
  );
  // A row the duplicate check does not show keeps this id, so this lesson takes a random one.
  if (!taken) entry.id = id;
  // A caller's project is its checked one; the store's own folder would name the server.
  const write =
    caller === undefined
      ? { entry, actor: CLI_ACTOR }
      : { entry: { ...entry, originProject: caller.originProject }, actor: caller.actor };
  await store.entryWrites.writeEntry(write);
  embed?.(write.entry);
  return 'stored';
}
