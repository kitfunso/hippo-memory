// What retired a note, read back from what the writes stored; a fact with no record stays null.
import type { MemoryEntry } from '../../base/memory/entry.js';
import { isQuarantineScope } from '../../base/memory/liveness.js';
import { isOutOfDate } from '../../base/memory/stale-mark.js';
import type { AuditOp } from '../../base/records/audit-ops.js';
import type { SavableKind } from '../../base/records/object-types.js';
import type { AuditEvent } from '../../base/ports/store/types.js';
import { readsOwnStore, type ProjectRef } from '../../base/scope/project-identity.js';
import { recallProjectAdmits } from '../../base/scope/read-admission.js';
import { canReadScope } from '../../base/scope/recall-scope.js';
import { isJsonObject, isJsonString, knownOption, type JsonValue } from '../../base/util/json.js';
import { MAX_AUDIT_LIMIT } from '../../base/util/limits.js';
import { framedText } from '../../domain/trust/instruction-detect.js';
import type { ContextWith } from '../types.js';

/** One act that retired a note. */
export interface RetiredAct {
  readonly at: string | null;
  readonly by: string | null;
  readonly why: string | null;
  readonly replacedBy: string | null;
  /** What stands where no id does; unset reads as not recorded. */
  readonly noId?: string;
}

/** A note whose row is gone. Its text is not on record, or `hidden` tells why it stays unseen. */
export interface GoneMemory {
  readonly act: RetiredAct;
  readonly hidden?: 'edited' | 'deleted';
}

type RetireContext = ContextWith<'objects' | 'connectorEvents'>;
type Project = ProjectRef | undefined;
type Replacement = Pick<RetiredAct, 'replacedBy' | 'noId'>;

const NONE_NAMED = 'no memory was named';
const UNREADABLE = 'a newer text that is gone or not yours to read';
const UNRECORDED: RetiredAct = { at: null, by: null, why: null, replacedBy: null };

const SAVABLE: readonly SavableKind[] = [
  'decision',
  'process',
  'policy',
  'skill',
  'project_brief',
  'customer_note',
];

const kindName = (kind: SavableKind): string => kind.replace('_', ' ');

const mayRead = (ctx: RetireContext, row: MemoryEntry, project: Project): boolean =>
  canReadScope(ctx.actor, row.scope ?? null) && recallProjectAdmits(row, project);

/** The rows of `op` about one target, newest first. */
const auditRows = (ctx: RetireContext, op: AuditOp, targetId: string) =>
  ctx.store.auditLog.listAuditEvents({
    tenantId: ctx.tenantId,
    op,
    targetIds: [targetId],
    limit: MAX_AUDIT_LIMIT,
  });

async function rowById(ctx: RetireContext, id: string): Promise<MemoryEntry | undefined> {
  const [row] = await ctx.store.entriesByIds([id], ctx.tenantId);
  return row;
}

/** The replacement's id when this reader may read it, else the words that stand for it. */
function named(ctx: RetireContext, row: MemoryEntry | undefined, project: Project): Replacement {
  if (row && mayRead(ctx, row, project)) return { replacedBy: row.id };
  return { replacedBy: null, noId: UNREADABLE };
}

/** A new object took the note's place: its context or change summary is the reason, read now. */
async function objectReplaced(
  ctx: RetireContext,
  kind: SavableKind,
  newId: string | null | undefined,
  project: Project,
) {
  const next = newId ? await rowById(ctx, newId) : undefined;
  const why = `a new ${kindName(kind)} took its place`;
  if (!next || !mayRead(ctx, next, project)) return { why, ...named(ctx, next, project) };
  const query = { memoryId: next.id, limit: 1 };
  const [object] = await ctx.store.objects.listObjects(ctx.tenantId, kind, query);
  const words = object && ('context' in object ? object.context : object.changeSummary);
  const reason = words ? `${why}: ${framedText(next.tags, words)}` : why;
  return { why: reason, replacedBy: next.id };
}

/** The act that a `remember` row records; undefined for a row of any other write. */
async function notedAct(
  ctx: RetireContext,
  row: AuditEvent,
  project: Project,
): Promise<RetiredAct | undefined> {
  const note: JsonValue | undefined = row.metadata['retired'];
  if (!isJsonObject(note)) return undefined;
  const act = { at: row.ts, by: row.actor, replacedBy: null };
  if (note['by'] === 'invalidate') {
    const why = 'invalidate: it was marked out of date (words typed with --reason are not kept)';
    return { ...act, why, noId: NONE_NAMED };
  }
  const kind = knownOption(SAVABLE, note['kind']);
  const newId = note['replacedBy'];
  if (note['by'] !== 'replaced' || !kind || !isJsonString(newId)) return undefined;
  return { ...act, ...(await objectReplaced(ctx, kind, newId, project)) };
}

/** The act on an object's own note: the object row keeps its day. */
async function objectAct(
  ctx: RetireContext,
  entry: MemoryEntry,
  project: Project,
): Promise<RetiredAct | undefined> {
  const kind = knownOption(SAVABLE, entry.source);
  if (!kind) return undefined;
  const { objects } = ctx.store;
  const query = { memoryId: entry.id, limit: 1 };
  const [object] = await objects.listObjects(ctx.tenantId, kind, query);
  if (!object) return undefined;
  const closed = object.status === 'closed';
  const at = closed ? object.closedAt : object.supersededAt;
  if (!at) return undefined;
  const op = closed ? (`${kind}_close` as const) : (`${kind}_supersede` as const);
  const [event] = await auditRows(ctx, op, String(object.id));
  const act = { at, by: event?.actor ?? null, replacedBy: null };
  if (closed) return { ...act, why: `the ${kindName(kind)} was closed`, noId: NONE_NAMED };
  const next =
    object.supersededBy === null
      ? null
      : await objects.objectById(ctx.tenantId, kind, object.supersededBy);
  return { ...act, ...(await objectReplaced(ctx, kind, next?.memoryId, project)) };
}

/** The act that set the note's own link; the link stands when no supersede row does. */
async function linkAct(ctx: RetireContext, entry: MemoryEntry): Promise<RetiredAct | undefined> {
  if (!entry.supersededBy) return undefined;
  const [row] = await auditRows(ctx, 'supersede', entry.id);
  if (!row) return { ...UNRECORDED, replacedBy: entry.supersededBy };
  const why = 'supersede: a newer version took its place';
  return { at: row.ts, by: row.actor, why, replacedBy: entry.supersededBy };
}

/** What retired `entry`, oldest act first; none for a note that is not retired, or that this reader
 * of `project` may not read. */
export async function retirementOf(
  ctx: RetireContext,
  entry: MemoryEntry,
  project: Project,
): Promise<readonly RetiredAct[]> {
  if (!isOutOfDate(entry) && !entry.supersededBy) return [];
  if (!mayRead(ctx, entry, project)) return [];
  const writes = (await auditRows(ctx, 'remember', entry.id)).reverse();
  const found = [
    ...(await Promise.all(writes.map((row) => notedAct(ctx, row, project)))),
    await objectAct(ctx, entry, project),
    await linkAct(ctx, entry),
  ].filter((act) => act !== undefined);
  if (found.length === 0) return [UNRECORDED];
  return found.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));
}

async function newTextOf(
  ctx: RetireContext,
  goneId: string,
  reason: string,
  project: Project,
): Promise<Replacement> {
  const approved = /^source_edited:approved:(.+)$/.exec(reason)?.[1];
  if (approved) return named(ctx, await rowById(ctx, approved), project);
  // Only a Slack reason holds the address of the item.
  const slack = /^source_edited:slack:([^:]+):([^:]+):([^:]+)$/.exec(reason);
  if (!slack) return { replacedBy: null };
  // No event is logged under a memory id, so the lookup answers the rows at the address.
  const record = await ctx.store.connectorEvents.eventRecord(
    { connector: 'slack', eventId: goneId },
    { artifactRef: `slack://${slack[1]}/${slack[2]}/${slack[3]}`, tenantId: ctx.tenantId },
  );
  const rowIds = record.seen ? [] : (record.rowIds ?? []);
  const [newest] = (await ctx.store.entriesByIds(rowIds, ctx.tenantId))
    .filter((row) => !isQuarantineScope(row.scope))
    .sort((a, b) => Date.parse(b.validFrom) - Date.parse(a.validFrom));
  return named(ctx, newest, project);
}

// No record names its project, so only an admin who reads the store as its own is told.
async function goneAtSource(
  ctx: RetireContext,
  id: string,
  project: Project,
): Promise<GoneMemory | undefined> {
  const [row] = await auditRows(ctx, 'archive_raw', id);
  const reason = row?.metadata['reason'];
  if (!isJsonString(reason)) return undefined;
  const hidden = knownOption(['edited', 'deleted'], /^source_(\w+):/.exec(reason)?.[1]);
  const ownStore = project === undefined || readsOwnStore(project);
  if (!hidden || ctx.actor.role !== 'admin' || !ownStore) return undefined;
  const why = `${hidden} at its source (${reason})`;
  const act = { at: row.ts, by: row.actor, why, replacedBy: null };
  if (hidden === 'deleted') return { act: { ...act, noId: 'nothing, it was deleted' }, hidden };
  return { act: { ...act, ...(await newTextOf(ctx, id, reason, project)) }, hidden };
}

/** Follows sleep's join from row to row to the one that stands now. */
async function joinedBySleep(
  ctx: RetireContext,
  id: string,
  project: Project,
): Promise<GoneMemory | undefined> {
  let first: AuditEvent | undefined;
  const seen = new Set<string>();
  for (let next = id; !seen.has(next);) {
    seen.add(next);
    const [row] = await auditRows(ctx, 'forget', next);
    const twin = /^dedup: duplicate of (\S+)$/.exec(String(row?.metadata['reason']))?.[1];
    if (!row || !twin) return undefined;
    first ??= row;
    next = twin;
    const kept = await rowById(ctx, next);
    if (!kept) continue;
    // The join keeps to one scope and project, so the row that stands answers for the gone one.
    if (!mayRead(ctx, kept, project)) return undefined;
    const why = 'sleep removed it as a duplicate';
    return { act: { at: first.ts, by: first.actor, why, replacedBy: kept.id } };
  }
  return undefined;
}

/** What is on record of the note `id`, whose row is gone; undefined when there is nothing this
 * reader of `project` may be told. */
export async function goneMemory(
  ctx: RetireContext,
  id: string,
  project: Project,
): Promise<GoneMemory | undefined> {
  return (await goneAtSource(ctx, id, project)) ?? (await joinedBySleep(ctx, id, project));
}
