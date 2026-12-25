// The typed objects as one seam: each call names its kind, so the HTTP routes and the CLI verbs
// make the same calls, and the caller's tenant, actor and half-life come from the Context alone.
import type { ObjectByKind, ObjectKind, SavableKind } from '../../base/records/object-types.js';
import {
  CUSTOMER_NOTE,
  type SaveCustomerNoteOptions,
} from '../../domain/objects/customer-notes.js';
import { DECISION, type SaveDecisionOptions } from '../../domain/objects/decisions.js';
import type {
  ObjectDescriptor,
  ObjectListOptions,
  SavableDescriptor,
} from '../../domain/objects/descriptor.js';
import { INCIDENT } from '../../domain/objects/incidents.js';
import {
  closeObject,
  listObjects,
  objectById,
  saveObject,
  type ObjectSaveSite,
} from '../../domain/objects/lifecycle.js';
import { POLICY, type SavePolicyOptions } from '../../domain/objects/policies.js';
import { PROCESS, type SaveProcessOptions } from '../../domain/objects/processes.js';
import {
  PROJECT_BRIEF,
  type SaveProjectBriefOptions,
} from '../../domain/objects/project-briefs.js';
import { SKILL, type SaveSkillOptions } from '../../domain/objects/skills.js';
import { extractPathTags } from '../../domain/search/path-context.js';
import type { RemovalReport } from '../memories/removal.js';
import type { Context, ContextWith } from '../types.js';

export type { ObjectListOptions } from '../../domain/objects/descriptor.js';

/** What a save of each kind takes. */
export interface ObjectWrites {
  decision: SaveDecisionOptions;
  process: SaveProcessOptions;
  policy: SavePolicyOptions;
  skill: SaveSkillOptions;
  project_brief: SaveProjectBriefOptions;
  customer_note: SaveCustomerNoteOptions;
}

/** Where a write was made: a CLI write names its working folder, whose path segments tag the
 * mirror memory. */
export interface WriteOrigin {
  readonly folder: string;
}

/** Each savable kind's descriptor, typed per kind so a generic call gets its kind's write back. */
type SavableDescriptors = { readonly [K in SavableKind]: SavableDescriptor<K, ObjectWrites[K]> };
type ObjectDescriptors = { readonly [K in ObjectKind]: ObjectDescriptor<K> };

const SAVABLE: SavableDescriptors = {
  decision: DECISION,
  process: PROCESS,
  policy: POLICY,
  skill: SKILL,
  project_brief: PROJECT_BRIEF,
  customer_note: CUSTOMER_NOTE,
};

const DESCRIPTORS: ObjectDescriptors = { ...SAVABLE, incident: INCIDENT };

/** The caller a save of this request records, under the store root's half-life. */
function saveSiteOf(ctx: Context): ObjectSaveSite {
  const { defaultHalfLifeDays: baseHalfLifeDays } = ctx.config;
  return {
    baseHalfLifeDays,
    tenantId: ctx.tenantId,
    actor: ctx.actor.subject,
    now: ctx.infra.clock(),
  };
}

/** The write with the tags its origin adds; a write with no origin keeps its own. */
export function taggedFrom<W extends { extraTags?: string[] }>(
  write: W,
  origin: WriteOrigin | undefined,
): W {
  return origin === undefined ? write : { ...write, extraTags: extractPathTags(origin.folder) };
}

/** The statuses a kind's rows take, in the order its error text lists them. */
export function objectStates<K extends ObjectKind>(
  kind: K,
): ReadonlySet<ObjectByKind[K]['status']> {
  return DESCRIPTORS[kind].states;
}

/** The caller's objects of one kind, newest first. */
export function objectList<K extends ObjectKind>(
  ctx: ContextWith<'objects'>,
  kind: K,
  opts: ObjectListOptions<K>,
): Promise<ObjectByKind[K][]> {
  return listObjects(ctx.store.objects, DESCRIPTORS[kind], ctx.tenantId, opts);
}

/** One object by table id, or null when the caller's tenant has none. */
export function objectGet<K extends ObjectKind>(
  ctx: ContextWith<'objects'>,
  kind: K,
  id: number,
): Promise<ObjectByKind[K] | null> {
  return objectById(ctx.store.objects, DESCRIPTORS[kind], ctx.tenantId, id);
}

/** Retires one object as the caller. Its mirror memory is marked stale in the same write, and the
 * shared copy of it goes, except for an incident, whose memory stays as saved. */
export async function objectClose<K extends ObjectKind>(
  ctx: ContextWith<'objects'>,
  kind: K,
  id: number,
): Promise<ObjectByKind[K] & RemovalReport> {
  const mirror = kind === 'incident' ? null : await objectGet(ctx, kind, id);
  const removeCopies = await copyRemoval(ctx, [mirror?.memoryId]);
  const closed = await closeObject(ctx.store.objects, DESCRIPTORS[kind], {
    tenantId: ctx.tenantId,
    id,
    actor: ctx.actor.subject,
    now: ctx.infra.clock(),
  });
  return { ...closed, ...(await removeCopies()) };
}

/** Creates an object, or the version that replaces the one its write names, with its mirror
 * memory in one write. The shared copy of a memory it replaces goes, a promoted one stays. */
export async function objectCreate<K extends SavableKind>(
  ctx: ContextWith<'objects'>,
  kind: K,
  write: ObjectWrites[K],
  origin?: WriteOrigin,
): Promise<ObjectByKind[K] & RemovalReport> {
  const { supersedesId, weakensMemoryId } = SAVABLE[kind].draft(write, ctx.infra.clock());
  const old = supersedesId === undefined ? null : await objectGet(ctx, kind, supersedesId);
  const removeCopies = await copyRemoval(ctx, [weakensMemoryId, old?.memoryId]);
  const tagged = taggedFrom(write, origin);
  const saved = await saveObject(ctx.store.objects, SAVABLE[kind], saveSiteOf(ctx), tagged);
  return { ...saved, ...(await removeCopies()) };
}

/** The removal of the shared copies of the memories a write is about to retire. All it reads and loads
 * comes before that write: once the write commits, nothing here may fail as if it had not. */
async function copyRemoval(
  ctx: ContextWith<'objects'>,
  retiring: readonly (string | null | undefined)[],
): Promise<() => Promise<RemovalReport>> {
  const ids = retiring.flatMap((id) => id ?? []);
  const rows = ids.length === 0 ? [] : await ctx.store.entriesByIds(ids, ctx.tenantId);
  if (rows.length === 0) return async () => ({});
  const { reportRemoval } = await import('../memories/removal.js');
  return () => reportRemoval(ctx, rows, [], { promoted: 'keep', replaced: true });
}

export interface ObjectSupersedeOptions<K extends SavableKind> {
  readonly id: number;
  readonly next: (existing: ObjectByKind[K]) => ObjectWrites[K];
  readonly origin?: WriteOrigin;
}

/** The version that replaces object `id`, built from it by `next`, or null when the tenant has
 * no such object; the save's own check that `id` is still active is the one that counts. */
export async function objectSupersede<K extends SavableKind>(
  ctx: ContextWith<'objects'>,
  kind: K,
  { id, next, origin }: ObjectSupersedeOptions<K>,
): Promise<ObjectByKind[K] | null> {
  const existing = await objectGet(ctx, kind, id);
  if (existing === null) return null;
  return objectCreate(ctx, kind, next(existing), origin);
}
