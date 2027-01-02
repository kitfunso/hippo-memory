// The compaction record's SQL: one record per Claude Code compaction, and the rows its summary's
// items become.
import * as path from 'node:path';
import { otherSessionsRequest } from '../../rules/request-ids.js';
import { REPLAY_AFTER_MS } from '../../../base/session/compaction-timing.js';
import { isStringValue } from '../../../base/session/capture-contract.js';
import {
  itemWords,
  restates,
  ruleText,
  writableItemRows,
} from '../../../base/util/compaction-items.js';
import type { RolledBack } from '../../../db/busy.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { gatedWrite } from './gated-write.js';
import { askInWrite } from '../review/forgotten.js';
import {
  COMPACTION_MEMORY_TAG,
  COMPACTION_SOURCE_PREFIX,
  Layer,
  RULE_TAG,
  createMemory,
  generateId,
  type MemoryEntry,
} from '../../../base/memory/entry.js';
import {
  inGlobalStore,
  projectId,
  projectNames,
  type ProjectRef,
} from '../../../base/scope/project-identity.js';
import { fallbackOrigin } from '../../../host/host.js';
import { isPrivateChat } from '../../../host/private-chat.js';
import { getHippoRoot, isInitialized } from '../../../host/project-identity.js';
import { AGENT_WORDS } from '../../../base/memory/agent-words.js';
import {
  compactionProgress,
  compactionRowsByRequest,
  heldMemoryRows,
  insertStartedCompaction,
  insertSummarizedCompaction,
  latestStartedRows,
  markCompactionDone,
  markCompactionSummarized,
  markSnapshotSavedRow,
  type CompactionRow,
  type CompactionStatus,
} from './compaction-rows.js';
import { strengthenRetrievedOn, writeEntryMirrors } from '../entries/entry-writes.js';
import { updateStats } from '../entries/index-and-stats.js';
import type { StoreFiles } from '../runtime/open.js';
import { errorFields, errorMessage, log as hippoLog } from '../../../base/util/log.js';
import type { ForgottenCheck } from '../../../base/ports/store/rejections.js';
import type {
  CallerItems,
  CompactionStart,
  CompactionText,
} from '../../../base/ports/store/capture.js';
import { handleNow, handleStamp } from '../runtime/handle-clock.js';

export type { CompactionStatus };

/** Where a step's lines go: a hook's log file, or the notes a port method answers. A line that
 * carries the error it caught also reaches the shared logger with that error's fields. */
export type Log = <E>(message: string, err?: E) => void;

export interface CompactionRecord {
  id: string;
  tenantId: string;
  sessionId: string;
  originProject: string;
  trigger: string | null;
  cwd: string | null;
  transcriptPath: string | null;
  snapshotSaved: boolean;
  startedAt: string;
  summarizedAt: string | null;
  summary: string | null;
  items: string[];
  itemsWritten: number;
  status: CompactionStatus;
}

/**
 * Where the session ran: rows written through the global store or a shared store keep the project
 * the session was in.
 */
function compactionProject({ host, hippoRoot }: StoreFiles, cwd: string | null): ProjectRef {
  if (!host.isGlobalRoot(hippoRoot) && !host.isSharedStore(hippoRoot)) {
    return host.projectIdentity(path.dirname(hippoRoot));
  }
  // No cwd means user-global, as stampOriginProject gives the global store; undefined would fall
  // back to the hook's own cwd.
  if (cwd === null) return '';
  const project = host.projectIdentity(cwd);
  return host.isSharedStore(hippoRoot) ? project : inGlobalStore(project);
}

/** The record column cannot hold NULL, but an item from an unknown folder on a shared store must
 * not read as user-global. */
function itemOrigin({ host, hippoRoot }: StoreFiles, ctx: ItemContext): string | null {
  return ctx.cwd === null && host.isSharedStore(hippoRoot)
    ? fallbackOrigin(host, hippoRoot)
    : ctx.originProject;
}

export function compactionOrigin(files: StoreFiles, cwd: string | null): string {
  return projectId(compactionProject(files, cwd));
}

/** The names a record's held rows may carry: its origin, plus the folder name rows saved before
 * project ids used. */
function heldOrigins(
  files: StoreFiles,
  cwd: string | null,
  originProject: string,
): readonly string[] {
  const names = projectNames(compactionProject(files, cwd));
  return names.includes(originProject) ? names : [originProject];
}

/** The item strings a row holds, or null (after a warning naming the row) once its items_json
 * will not parse. */
function rowItems(row: CompactionRow): string[] | null {
  if (row.items_json === null) return [];
  try {
    const listed = JSON.parse(row.items_json);
    return Array.isArray(listed) ? listed.filter(isStringValue) : [];
  } catch (err) {
    hippoLog.warnThenDebug(
      'compaction-items-json',
      `compaction ${row.id} skipped: its items_json is not valid JSON (${errorMessage(err)})`,
      errorFields(err),
    );
    return null;
  }
}

/** The record a row holds, or null for a row whose items cannot be read, so one bad row costs
 * only itself. */
export function toRecord(row: CompactionRow): CompactionRecord | null {
  const items = rowItems(row);
  if (items === null) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    sessionId: row.session_id,
    originProject: row.origin_project,
    trigger: row.compact_trigger,
    cwd: row.cwd,
    transcriptPath: row.transcript_path,
    snapshotSaved: row.snapshot_saved === 1,
    startedAt: row.started_at,
    summarizedAt: row.summarised_at,
    summary: row.summary,
    items,
    itemsWritten: row.items_written,
    status: row.status,
  };
}

export function startCompaction(
  db: DatabaseSyncLike,
  tenantId: string,
  start: CompactionStart,
  at: Date = handleNow(db),
): string {
  const id = generateId('cmp');
  insertStartedCompaction(db, tenantId, { id, ...start, startedAt: at.toISOString() });
  return id;
}

/** A caller's request id and the session that sent it. */
interface CompactionRequestOptions {
  readonly tenantId: string;
  readonly requestId: string;
  readonly sessionId: string;
}

/** The record a caller's request made, whatever state it reached, so a retry neither writes its
 * items twice nor starts a second record. Another session's id is a ConflictError. */
export function compactionByRequest(
  db: DatabaseSyncLike,
  { tenantId, requestId, sessionId }: CompactionRequestOptions,
): CompactionRecord | null {
  const record = compactionRowsByRequest(db, tenantId, requestId).map(toRecord)[0] ?? null;
  if (record !== null && record.sessionId !== sessionId) throw otherSessionsRequest();
  return record;
}

/** Pre-compact's record for the compaction that is ending: the session's newest `started` one
 * within REPLAY_AFTER_MS before `at`. An older one is left for the transcript fill. */
function latestStarted(
  db: DatabaseSyncLike,
  tenantId: string,
  sessionId: string,
  at: Date,
): CompactionRecord | null {
  return (
    latestStartedRows(db, {
      tenantId,
      sessionId,
      notAfter: at.toISOString(),
      notBefore: new Date(at.getTime() - REPLAY_AFTER_MS).toISOString(),
    }).map(toRecord)[0] ?? null
  );
}

/** Moves a `started` record to `summarised`; false when another process already moved it. The
 * request id lands in the same statement, so no crash leaves the record unfindable by its retry. */
interface MarkSummarizedOptions {
  readonly text: CompactionText;
  readonly summarizedAt: string;
  readonly requestId?: string;
}

export function markSummarized(
  db: DatabaseSyncLike,
  tenantId: string,
  id: string,
  options: MarkSummarizedOptions,
): boolean {
  const { text, summarizedAt, requestId } = options;
  return markCompactionSummarized(db, tenantId, id, {
    summary: text.summary,
    itemsJson: JSON.stringify(text.items),
    summarizedAt,
    requestId,
  });
}

/** On the caller's handle and tenant, so a server marks the record under the caller's tenant
 * with its own wait. */
export function markSnapshotSaved(db: DatabaseSyncLike, tenantId: string, recordId: string): void {
  markSnapshotSavedRow(db, tenantId, recordId);
}

/** A caller's checked project, and the id its retries carry so a retry finds this record. */
interface SummaryCaller {
  originProject?: string;
  requestId?: string;
}

interface RecordSummaryOptions {
  readonly meta: Omit<CompactionStart, 'originProject'>;
  readonly text: CompactionText;
  readonly at: Date;
  readonly caller?: SummaryCaller;
}

/** Puts the summary on the session's `started` record, or inserts a `summarised` one when
 * pre-compact wrote none. One statement each. */
export function recordSummary(
  db: DatabaseSyncLike,
  files: StoreFiles,
  tenantId: string,
  options: RecordSummaryOptions,
): CompactionRecord {
  const { meta, text, at, caller = {} } = options;
  const now = handleStamp(db);
  const itemsJson = JSON.stringify(text.items);
  const { requestId } = caller;
  const started = latestStarted(db, tenantId, meta.sessionId, at);
  if (started && markSummarized(db, tenantId, started.id, { text, summarizedAt: now, requestId })) {
    return {
      ...started,
      summary: text.summary,
      items: text.items,
      summarizedAt: now,
      status: 'summarised',
    };
  }
  const originProject = caller.originProject ?? compactionOrigin(files, meta.cwd);
  const id = generateId('cmp');
  insertSummarizedCompaction(
    db,
    tenantId,
    { ...meta, originProject, startedAt: at.toISOString() },
    { id, summary: text.summary, itemsJson, summarizedAt: now, requestId },
  );
  return {
    id,
    tenantId,
    sessionId: meta.sessionId,
    originProject,
    trigger: meta.trigger,
    cwd: meta.cwd,
    transcriptPath: meta.transcriptPath,
    snapshotSaved: false,
    startedAt: at.toISOString(),
    summarizedAt: now,
    summary: text.summary,
    items: text.items,
    itemsWritten: 0,
    status: 'summarised',
  };
}

export interface ItemContext {
  tenantId: string;
  /** null when the record step failed: the items still go in, with no record to close. */
  recordId: string | null;
  sessionId: string;
  originProject: string;
  /** Where the session ran, so rows held under the project's older folder name count too. */
  cwd: string | null;
  items: string[];
  /** When the chat began, if known. */
  chatStartedAt?: string;
  /** Set when another machine sent the items: its audit actor and its project's names, since the
   * server's folder is neither, and the restricted scope its rows go into, or the person's own scope
   * for the `personal` ones. */
  caller?: { actor: string; origins: readonly string[]; scope: string | null } & Pick<
    CallerItems,
    'personal'
  >;
}

interface Held {
  /** null for a row this batch wrote, which needs no strengthening. */
  id: string | null;
  sessionId: string | null;
  words: string[];
}

/** Live rows of one tenant and origin that default recall shows, and those of `scope`: a
 * compaction often restates what an earlier one, or the user, already saved. */
function heldRows(
  db: DatabaseSyncLike,
  tenantId: string,
  origins: readonly string[],
  pinnedOnly = false,
  scope?: string | null,
): Held[] {
  return heldMemoryRows(db, tenantId, origins, pinnedOnly, scope).map((r) => ({
    id: r.id,
    sessionId: r.source_session_id,
    words: itemWords(r.content),
  }));
}

interface ItemWrites {
  written: MemoryEntry[];
  /** How many of `written` went to the person's own scope. */
  personal?: number;
  repeats: number;
  refused: number;
  restated: string[];
}

interface CompactionEntryOptions {
  readonly text: string;
  readonly ctx: ItemContext;
  readonly origin: string | null;
  /** A 'Rule:' item: written as a pin. */
  readonly rule: boolean;
  readonly baseHalfLifeDays: number;
  readonly now: Date;
}

function compactionEntry({
  text,
  ctx,
  origin,
  rule,
  baseHalfLifeDays,
  now,
}: CompactionEntryOptions): MemoryEntry {
  return {
    ...createMemory(
      text,
      {
        layer: Layer.Episodic,
        tags: rule ? [COMPACTION_MEMORY_TAG, RULE_TAG] : [COMPACTION_MEMORY_TAG],
        pinned: rule,
        source: `${COMPACTION_SOURCE_PREFIX}${ctx.sessionId}`,
        confidence: 'observed',
        kind: 'distilled',
        sourceSessionId: ctx.sessionId,
        // A server's own rules say who reads a caller's items.
        artifactRef: ctx.caller ? undefined : AGENT_WORDS,
        tenantId: ctx.tenantId,
        scope: ctx.caller?.scope,
        baseHalfLifeDays,
      },
      now,
    ),
    originProject: origin,
  };
}

interface WriteItemRowsOptions {
  readonly files: StoreFiles;
  readonly ctx: ItemContext;
  readonly rows: readonly string[];
  readonly baseHalfLifeDays: number;
  readonly isForgotten: (item: string) => boolean;
}

interface ItemPlace {
  readonly origin: string | null;
  readonly held: Held[];
}

interface ItemPlaces {
  readonly plain: ItemPlace;
  readonly rule: ItemPlace;
}

interface ItemOrigins {
  /** Every name of the project the session ran in. */
  readonly origins: readonly string[];
  readonly origin: string | null;
  readonly ruleOrigin: string | null;
}

/** Whether the session ran in a folder with a store of its own. */
function hasOwnStore({ host }: StoreFiles, cwd: string | null): boolean {
  const store = cwd === null ? null : getHippoRoot(cwd);
  return store !== null && isInitialized(store) && !host.isGlobalRoot(store);
}

function itemOrigins(files: StoreFiles, ctx: ItemContext): ItemOrigins {
  const origins = ctx.caller?.origins ?? heldOrigins(files, ctx.cwd, ctx.originProject);
  const origin = ctx.caller === undefined ? itemOrigin(files, ctx) : ctx.originProject;
  // A standing rule holds in every folder the person works in, so the global store gives it none.
  // SHORTCUT: a project store keeps its rules in that project; also write them global if users ask.
  const inEach =
    ctx.caller === undefined &&
    files.host.isGlobalRoot(files.hippoRoot) &&
    // A private chat, and a folder with a store that others read, save here for that folder alone.
    !isPrivateChat(ctx.sessionId) &&
    !hasOwnStore(files, ctx.cwd);
  const ruleOrigin = inEach ? '' : origin;
  return { origins, origin, ruleOrigin };
}

/** What the marks of deleted notes are asked: each item as it is stored. A summary has no
 * times, so its items count as said when the chat began. */
function itemChecks(
  files: StoreFiles,
  ctx: ItemContext,
  items: readonly string[],
): ForgottenCheck[] {
  const { origins: projectNames, origin, ruleOrigin } = itemOrigins(files, ctx);
  const { scope, personal } = ctx.caller ?? {};
  return items.map((item) => {
    const rule = ruleText(item);
    const row = {
      content: rule ?? item,
      scope: personal?.items.includes(item) ? personal.scope : scope,
      originProject: rule === null ? origin : ruleOrigin,
    };
    return { row, projectNames, saidAt: ctx.chatStartedAt };
  });
}

/** Where ordinary items and 'Rule:' items go, each with the rows a restatement is checked against. */
function itemPlaces(db: DatabaseSyncLike, files: StoreFiles, ctx: ItemContext): ItemPlaces {
  const { origins, origin, ruleOrigin } = itemOrigins(files, ctx);
  const scope = ctx.caller?.scope;
  // Rules match pins only: an unpinned row that says the same must not stop the pin.
  const rulePins = heldRows(db, ctx.tenantId, ruleOrigin === '' ? [''] : origins, true, scope);
  // A plain item that says a rule pin again is a repeat, not a second row beside the pin.
  return {
    plain: { origin, held: [...heldRows(db, ctx.tenantId, origins, false, scope), ...rulePins] },
    rule: { origin: ruleOrigin, held: rulePins },
  };
}

/** Runs inside saveItems' transaction: restatements of held rows are counted, the rest go
 * through the write gate. */
function writeItemRows(
  db: DatabaseSyncLike,
  { files, ctx, rows, baseHalfLifeDays, isForgotten }: WriteItemRowsOptions,
): ItemWrites {
  const out: ItemWrites = { written: [], repeats: 0, refused: 0, restated: [] };
  const places = itemPlaces(db, files, ctx);
  const restated = new Set<string>();
  for (const item of rows) {
    const rule = ruleText(item);
    const text = rule ?? item;
    const place = rule === null ? places.plain : places.rule;
    const textWords = itemWords(text);
    const match = place.held.find((h) => restates(textWords, h.words));
    if (match) {
      out.repeats++;
      if (match.id !== null && match.sessionId !== ctx.sessionId) restated.add(match.id);
      continue;
    }
    // createMemory throws below 3 chars, which would sink the whole transaction.
    if (text.trim().length < 3 || isForgotten(item)) {
      out.refused++;
      continue;
    }
    const entry = compactionEntry({
      text,
      ctx,
      origin: place.origin,
      rule: rule !== null,
      baseHalfLifeDays,
      now: files.clock(),
    });
    if (
      // A short rule the summary marked is kept, as a short imported note is.
      gatedWrite(db, files, entry, {
        actor: ctx.caller?.actor ?? 'post-compact',
        worthCheck: rule === null,
      }) === 'written'
    ) {
      out.written.push(entry);
      const written = { id: null, sessionId: ctx.sessionId, words: textWords };
      place.held.push(written);
      if (rule !== null) places.plain.held.push(written);
    } else {
      out.refused++;
    }
  }
  out.restated = [...restated];
  return out;
}

/** writeItemRows for each scope the rows go into. */
function writeScopedRows(
  db: DatabaseSyncLike,
  { ctx, rows, ...rest }: WriteItemRowsOptions,
): ItemWrites {
  const { caller } = ctx;
  if (!caller?.personal) return writeItemRows(db, { ...rest, ctx, rows });
  const { scope, items } = caller.personal;
  const team = writeItemRows(db, { ...rest, ctx, rows: rows.filter((r) => !items.includes(r)) });
  const own = writeItemRows(db, {
    ...rest,
    ctx: { ...ctx, caller: { ...caller, scope } },
    rows: rows.filter((r) => items.includes(r)),
  });
  return {
    written: [...team.written, ...own.written],
    personal: own.written.length,
    repeats: team.repeats + own.repeats,
    refused: team.refused + own.refused,
    restated: [...new Set([...team.restated, ...own.restated])],
  };
}

/** After commit: report skips, mirror the new rows, bump the counter. */
function finishItemWrites(
  db: DatabaseSyncLike,
  files: StoreFiles,
  writes: ItemWrites,
  log: Log,
): void {
  if (writes.repeats > 0) log(`skipped ${writes.repeats} item(s) the store already holds`);
  if (writes.refused > 0) log(`skipped ${writes.refused} item(s) the write gate refused`);
  for (const entry of writes.written) writeEntryMirrors(db, files.hippoRoot, entry);
  if (writes.written.length > 0) {
    try {
      updateStats(db, files, { remembered: writes.written.length });
    } catch (err) {
      // The rows are committed; a counter that could not be bumped must not turn that into a failed
      // step.
      log('remembered counter not updated', err);
    }
  }
}

export interface SaveItemsOptions {
  readonly files: StoreFiles;
  readonly ctx: ItemContext;
  readonly log: Log;
  readonly baseHalfLifeDays: number;
  /** Told how many of the rows written here are the person's own. */
  readonly onPersonal?: (written: number) => void;
}

/** One check for each row, then the names in all that the record keeps: the summary, then each item,
 * as an item can stay in the record and become no row. */
function saveChecks(
  db: DatabaseSyncLike,
  files: StoreFiles,
  ctx: ItemContext,
  rows: readonly string[],
): ForgottenCheck[] {
  const { tenantId, recordId, items, chatStartedAt: saidAt } = ctx;
  const summary = recordId === null ? null : compactionProgress(db, tenantId, recordId)?.summary;
  const names = [summary ?? '', ...items].map((content) => ({
    row: { content },
    projectNames: [],
    saidAt,
    onlyNames: true as const,
  }));
  return [...itemChecks(files, ctx, rows), ...names];
}

/** The items that stay in the record; undefined when nothing was refused, so all of it stays. */
function itemsToKeep(
  items: readonly string[],
  rows: readonly string[],
  isForgotten: (check: number) => boolean,
): string[] | undefined {
  const refused = new Set(rows.filter((_, i) => isForgotten(i)));
  const [summaryNamed, ...itemNamed] = ['', ...items].map((_, i) => isForgotten(rows.length + i));
  const kept = items.filter((item, i) => !refused.has(item) && !itemNamed[i]);
  return kept.length === items.length && !summaryNamed ? undefined : kept;
}

/** Items that become rows, then the record `done`, in one transaction so two sessions cannot
 * both insert one text. Mirrors after commit. */
export function saveItems(
  db: DatabaseSyncLike,
  { files, ctx, log, baseHalfLifeDays, onPersonal }: SaveItemsOptions,
): number {
  const rows = writableItemRows(ctx.items, log);

  let finishedItems = 0;
  const question = { tenantId: ctx.tenantId, checks: () => saveChecks(db, files, ctx, rows) };
  const save = (
    isForgotten: (check: number) => boolean,
    rollback: <V>(value: V) => RolledBack<V>,
  ): ItemWrites | RolledBack<null> => {
    if (ctx.recordId !== null) {
      // A replayer that read the record before another finished it must not write its items again.
      const current = compactionProgress(db, ctx.tenantId, ctx.recordId);
      if (current?.status !== 'summarised') {
        finishedItems = current?.items_written ?? 0;
        return rollback(null);
      }
    }
    const forgotten = new Set(rows.filter((_, i) => isForgotten(i)));
    const written = writeScopedRows(db, {
      files,
      ctx,
      rows,
      baseHalfLifeDays,
      isForgotten: (item) => forgotten.has(item),
    });
    // Said again by another session is the same signal as being recalled; the same session carrying
    // it forward is not.
    const strengthen = {
      tenantId: ctx.tenantId,
      recallBoostAblated: !files.strength.recallStrengthens,
    };
    strengthenRetrievedOn(db, written.restated, strengthen, files);
    if (ctx.recordId !== null) {
      const kept = itemsToKeep(ctx.items, rows, isForgotten);
      markCompactionDone(db, ctx.tenantId, ctx.recordId, written.written.length, kept);
    }
    return written;
  };
  const writes = askInWrite<ItemWrites, null>(db, 'save_items', question, save);
  if (writes === null) {
    log(`${ctx.recordId} was already finished by another process`);
    return finishedItems;
  }
  finishItemWrites(db, files, writes, log);
  onPersonal?.(writes.personal ?? 0);
  return writes.written.length;
}
