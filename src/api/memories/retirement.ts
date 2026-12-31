// What retired a note, read back from what the writes stored; a fact with no record stays null.
import { DAG_LEVEL, REFINED_TAG, type MemoryEntry } from '../../base/memory/entry.js';
import { isQuarantineScope, isSuperseded } from '../../base/memory/liveness.js';
import { isOutOfDate, RETIRED_BY, type RetiredNote } from '../../base/memory/stale-mark.js';
import type { AuditOp } from '../../base/records/audit-ops.js';
import type { SavableKind } from '../../base/records/object-types.js';
import type { ConnectorEvent } from '../../base/ports/store.js';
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
  /** The act that set the note's own `supersededBy` link. */
  readonly link?: true;
  /** The note was retired before this act. */
  readonly again?: true;
}

/** A note whose row is gone: with neither `hidden` nor `sameAs`, its text is not on record. */
export interface GoneMemory {
  readonly act: RetiredAct;
  readonly hidden?: 'edited' | 'deleted';
  /** The row that stands and held the same text when sleep joined the two. */
  readonly sameAs?: MemoryEntry;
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

const auditRows = (ctx: RetireContext, op: AuditOp, targetIds: readonly string[]) =>
  ctx.store.auditLog.listAuditEvents({
    tenantId: ctx.tenantId,
    op,
    targetIds,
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

function noteIn(value: JsonValue | undefined): RetiredNote | undefined {
  if (!isJsonObject(value)) return undefined;
  const by = knownOption(RETIRED_BY, value['by']);
  if (by === undefined) return undefined;
  const text = (field: JsonValue | undefined) => (isJsonString(field) ? field : undefined);
  return {
    by,
    kind: text(value['kind']),
    reason: text(value['reason']),
    replacedBy: text(value['replacedBy']),
    ...(value['again'] === true && { again: true }),
  };
}

function reasonOf(note: RetiredNote, kind: SavableKind): string {
  if (note.by === 'commit') return 'a commit in the git log named it';
  if (note.by === 'closed') return `the ${kindName(kind)} was closed`;
  if (note.by === 'source_replaced') return 'the note it was read out of was replaced';
  // The row may have held a reason that a removal took, which an undo does not bring back.
  return `invalidate: ${note.reason ?? 'no reason is on record'}`;
}

async function notedAct(
  ctx: RetireContext,
  row: AuditEvent,
  note: RetiredNote,
  project: Project,
): Promise<RetiredAct> {
  const again = note.again && { again: note.again };
  const act = { at: row.ts, by: row.actor, replacedBy: null, noId: NONE_NAMED, ...again };
  const kind = knownOption(SAVABLE, note.kind) ?? 'decision';
  if (note.by !== 'replaced') return { ...act, why: reasonOf(note, kind) };
  return { ...act, ...(await objectReplaced(ctx, kind, note.replacedBy, project)) };
}

/** The acts of one note's supersede rows, oldest first. The audit list answers newest first. */
async function supersedeActs(
  ctx: RetireContext,
  entry: MemoryEntry,
  rows: readonly AuditEvent[],
  project: Project,
): Promise<RetiredAct[]> {
  const acts = rows.map(async (row, newest): Promise<RetiredAct> => {
    // An undone merge can move the link off the id that the newest row names.
    const link = newest === 0 ? entry.supersededBy : null;
    const newId = link ?? row.metadata['newId'];
    const next = isJsonString(newId) ? await rowById(ctx, newId) : undefined;
    const why = 'supersede: a newer version took its place';
    const act = { at: row.ts, by: row.actor, why, ...named(ctx, next, project) };
    return link ? { ...act, link: true } : act;
  });
  return (await Promise.all(acts)).reverse();
}

/** The act on an object's note that an older version retired: the object row kept its day. */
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
  const [event] = await auditRows(ctx, op, [String(object.id)]);
  const act = { at, by: event?.actor ?? null, replacedBy: null, noId: NONE_NAMED };
  if (closed) return { ...act, why: `the ${kindName(kind)} was closed` };
  const next =
    object.supersededBy === null
      ? null
      : await objects.objectById(ctx.tenantId, kind, object.supersededBy);
  return { ...act, ...(await objectReplaced(ctx, kind, next?.memoryId, project)) };
}

interface AuditRowsRead {
  readonly writes: readonly AuditEvent[];
  readonly supersedes: readonly AuditEvent[];
}

async function actsOf(
  ctx: RetireContext,
  entry: MemoryEntry,
  { writes, supersedes }: AuditRowsRead,
  project: Project,
): Promise<RetiredAct[]> {
  // Two acts in one millisecond keep the order of their rows through the sort below.
  const noted = [...writes].reverse().flatMap((row) => {
    const note = row.targetId === entry.id ? noteIn(row.metadata['retired']) : undefined;
    return note ? [{ row, note }] : [];
  });
  const acts = await Promise.all(noted.map(({ row, note }) => notedAct(ctx, row, note, project)));
  const own = supersedes.filter((row) => row.targetId === entry.id);
  acts.push(...(await supersedeActs(ctx, entry, own, project)));
  if (!noted.some(({ note }) => note.by === 'replaced' || note.by === 'closed')) {
    const older = await objectAct(ctx, entry, project);
    if (older) acts.push(older);
  }
  acts.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));
  // A link with no supersede row keeps its id, and an act with no record stands first.
  if (entry.supersededBy && own.length === 0) {
    const next = await rowById(ctx, entry.supersededBy);
    acts.unshift({ ...UNRECORDED, ...named(ctx, next, project), link: true });
  } else if (acts.length === 0 || acts[0].again) {
    acts.unshift(UNRECORDED);
  }
  return acts;
}

/** What retired each of `entries`, oldest act first. A note that is not retired, or that this
 * reader of `project` may not read, is absent. */
export async function retirementsOf(
  ctx: RetireContext,
  entries: readonly MemoryEntry[],
  project: Project,
): Promise<Map<string, readonly RetiredAct[]>> {
  const retired = entries.filter(
    (entry) => (isOutOfDate(entry) || isSuperseded(entry)) && mayRead(ctx, entry, project),
  );
  const found = new Map<string, readonly RetiredAct[]>();
  if (retired.length === 0) return found;
  const ids = retired.map((entry) => entry.id);
  const rows = {
    writes: await auditRows(ctx, 'remember', ids),
    supersedes: await auditRows(ctx, 'supersede', ids),
  };
  for (const entry of retired) found.set(entry.id, await actsOf(ctx, entry, rows, project));
  return found;
}

/** The address that an edit's stored reason names, and the event to look it up by: no event is
 * logged under a memory id, so the lookup answers the rows at the address. */
function editedItem(
  goneId: string,
  reason: string,
): { ref: string; event: ConnectorEvent } | undefined {
  const slack = /^source_edited:slack:([^:]+):([^:]+):([^:]+)$/.exec(reason);
  if (slack) {
    const ref = `slack://${slack[1]}/${slack[2]}/${slack[3]}`;
    return { ref, event: { connector: 'slack', eventId: goneId } };
  }
  const at = reason.indexOf(':github://');
  if (!reason.startsWith('source_edited:github:') || at < 0) return undefined;
  const event = {
    connector: 'github',
    idempotencyKey: goneId,
    deliveryId: '',
    eventName: '',
  } as const;
  return { ref: reason.slice(at + 1), event };
}

async function newTextOf(
  ctx: RetireContext,
  goneId: string,
  reason: string,
  project: Project,
): Promise<Replacement> {
  const approved = /^source_edited:approved:(.+)$/.exec(reason)?.[1];
  if (approved) return named(ctx, await rowById(ctx, approved), project);
  const item = editedItem(goneId, reason);
  if (!item) return { replacedBy: null, noId: undefined };
  const lookup = { artifactRef: item.ref, tenantId: ctx.tenantId };
  const record = await ctx.store.connectorEvents.eventRecord(item.event, lookup);
  const rowIds = record.seen ? [] : (record.rowIds ?? []);
  const rows = await ctx.store.entriesByIds(rowIds, ctx.tenantId);
  const [newest] = rows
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
  const [row] = await auditRows(ctx, 'archive_raw', [id]);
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

function joined(first: AuditEvent, kept: MemoryEntry, sameText: boolean): GoneMemory {
  const twice = String(first.metadata['reason']).startsWith('dedup: same text as ');
  const why = twice ? 'the same text was saved twice' : 'sleep removed it as a duplicate';
  // A model or a summary rebuild rewrites a row in place, and then its text proves nothing.
  const rewritten = kept.tags.includes(REFINED_TAG) || kept.dagLevel >= DAG_LEVEL.topic;
  const act = { at: first.ts, by: first.actor, why, replacedBy: kept.id };
  return sameText && !rewritten ? { act, sameAs: kept } : { act };
}

/** Follows sleep's join from row to row to the one that stands now. */
async function joinedBySleep(
  ctx: RetireContext,
  id: string,
  project: Project,
): Promise<GoneMemory | undefined> {
  let first: AuditEvent | undefined;
  let sameText = true;
  const seen = new Set<string>();
  for (let next = id; !seen.has(next);) {
    seen.add(next);
    const [row] = await auditRows(ctx, 'forget', [next]);
    const join = /^dedup: (same text|duplicate) (?:as|of) (\S+)$/.exec(
      String(row?.metadata['reason']),
    );
    if (!join) return undefined;
    first ??= row;
    sameText &&= join[1] === 'same text';
    next = join[2];
    const kept = await rowById(ctx, next);
    // The join keeps to one scope and project, so the row that stands answers for the gone one.
    if (kept) return mayRead(ctx, kept, project) ? joined(first, kept, sameText) : undefined;
  }
  return undefined;
}

/** What is on record of the note `id`, whose row is gone; null when there is nothing this reader
 * of `project` may be told. */
export async function goneMemory(
  ctx: RetireContext,
  id: string,
  project: Project,
): Promise<GoneMemory | null> {
  const gone = await goneAtSource(ctx, id, project);
  return gone ?? (await joinedBySleep(ctx, id, project)) ?? null;
}
