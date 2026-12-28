// Save, close, load-by-id and list for every typed object: the checks, the mirror memory and the
// error text, over the `objects` store group. Each flow runs once, over the `objects` group of
// whatever store the caller holds: the CLI's, a served one, or a test's. The tenant, the fields and
// the list status are checked first, so a bad request fails before a store is asked.

import { DEFAULT_LIST_LIMIT } from '../../base/util/limits.js';
import {
  assertNoZeroByte,
  BadRequestError,
  ConflictError,
  memoryNotFoundText,
  NotFoundError,
} from '../../base/errors/api-errors.js';
import { createMemory, Layer, type MemoryEntry } from '../../base/memory/entry.js';
import {
  isObjectRefusal,
  type ObjectByKind,
  type ObjectKind,
  type ObjectRefusal,
  type SavableKind,
} from '../../base/records/object-types.js';
import type {
  ObjectClose,
  ObjectListQuery,
  Objects,
  ObjectSave,
  SaveRefusal,
} from '../../base/ports/store.js';
import { assertTenantId } from '../../base/scope/tenant-id.js';
import type {
  ObjectDescriptor,
  ObjectDraft,
  ObjectListOptions,
  SavableDescriptor,
} from './descriptor.js';

/** An empty status or filter lists every row, as an absent one does. */
function listQuery<K extends ObjectKind>(
  d: ObjectDescriptor<K>,
  tenantId: string,
  opts: ObjectListOptions<K>,
): ObjectListQuery<K> {
  assertTenantId('listObjects', tenantId);
  if (opts.status && !d.states.has(opts.status)) {
    throw new BadRequestError(
      `status must be one of ${Array.from(d.states).join('|')}; got ${opts.status}`,
    );
  }
  return {
    status: opts.status || undefined,
    filter: opts.filter || undefined,
    limit: opts.limit ?? DEFAULT_LIST_LIMIT,
    after: opts.after,
  };
}

/** Newest first. */
export async function listObjects<K extends ObjectKind>(
  objects: Objects,
  d: ObjectDescriptor<K>,
  tenantId: string,
  opts: ObjectListOptions<K>,
): Promise<ObjectByKind[K][]> {
  return objects.listObjects(tenantId, d.kind, listQuery(d, tenantId, opts));
}

export async function objectById<K extends ObjectKind>(
  objects: Objects,
  d: ObjectDescriptor<K>,
  tenantId: string,
  id: number,
): Promise<ObjectByKind[K] | null> {
  assertTenantId('objectById', tenantId);
  return objects.objectById(tenantId, d.kind, id);
}

function closing<K extends ObjectKind>(
  d: ObjectDescriptor<K>,
  tenantId: string,
  actor: string,
  now: Date,
): ObjectClose<K> {
  assertTenantId('closeObject', tenantId);
  return { from: d.closableFrom, actor, at: now.toISOString() };
}

function closed<K extends ObjectKind>(
  d: ObjectDescriptor<K>,
  tenantId: string,
  id: number,
  written: ObjectByKind[K] | ObjectRefusal,
): ObjectByKind[K] {
  if (!isObjectRefusal(written)) return written;
  if (written.refused === 'missing') {
    throw new NotFoundError(`${d.label} ${id} not found for tenant ${tenantId}`);
  }
  if (written.refused !== 'status') {
    throw new NotFoundError(`${d.label} ${id} not found after UPDATE`);
  }
  const closable = d.closableFrom.join(' or ');
  throw new ConflictError(
    `${d.label} ${id} is ${d.closeRefusal ?? `not ${closable}`} (status='${written.status}'); only ${closable} ${d.plural} can be closed.`,
  );
}

/** Which object to retire, and who retires it when. */
export interface CloseObjectOptions extends ActedBy {
  readonly tenantId: string;
  readonly id: number;
}

/** Retires one object. Its mirror memory is marked stale in the same write, except for an
 * incident or a prediction, whose memory stays as saved. */
export async function closeObject<K extends ObjectKind>(
  objects: Objects,
  d: ObjectDescriptor<K>,
  { tenantId, id, actor, now }: CloseObjectOptions,
): Promise<ObjectByKind[K]> {
  const close = closing(d, tenantId, actor, now);
  return closed(d, tenantId, id, await objects.closeObject(tenantId, d.kind, id, close));
}

export interface ObjectMirrorOptions {
  readonly baseHalfLifeDays: number;
  readonly tenantId: string;
  readonly source: ObjectKind;
  readonly text: { readonly content: string; readonly tags: readonly string[] };
  readonly now: Date;
}

/** The memory a typed object writes beside its row, so recall finds the object. */
export function objectMirror({
  baseHalfLifeDays,
  tenantId,
  source,
  text,
  now,
}: ObjectMirrorOptions): MemoryEntry {
  // The mirror holds each text an object opens with, so this one check covers the object's own row too.
  assertNoZeroByte(source.replace('_', ' '), text.content);
  return createMemory(
    text.content,
    {
      tags: [source, ...text.tags],
      layer: Layer.Semantic,
      confidence: 'verified',
      source,
      baseHalfLifeDays,
      tenantId,
    },
    now,
  );
}

/** Where a save lands and who makes it; `baseHalfLifeDays` is the config default a new mirror
 * starts on. */
/** Who closes or opens an object, and the instant the row is stamped with. */
export interface ActedBy {
  readonly actor: string;
  readonly now: Date;
}

export interface ObjectSaveSite {
  readonly baseHalfLifeDays: number;
  readonly tenantId: string;
  readonly actor: string;
  /** The instant the object and its mirror are stamped with. */
  readonly now: Date;
}

function objectSave<K extends SavableKind>(
  site: ObjectSaveSite,
  kind: K,
  draft: ObjectDraft<K>,
): ObjectSave<K> {
  // The one text of a save that its mirror does not hold.
  assertNoZeroByte('change summary', draft.changeSummary);
  const mirror = objectMirror({
    baseHalfLifeDays: site.baseHalfLifeDays,
    tenantId: site.tenantId,
    source: kind,
    text: draft,
    now: site.now,
  });
  return {
    mirror,
    fields: draft.fields,
    supersedesId: draft.supersedesId,
    changeSummary: draft.changeSummary,
    weakensMemoryId: draft.weakensMemoryId,
    actor: site.actor,
    at: draft.at,
  };
}

function isSaveRefusal<T extends object>(written: T | SaveRefusal): written is SaveRefusal {
  return 'refused' in written;
}

function saved<K extends SavableKind, W>(
  d: SavableDescriptor<K, W>,
  tenantId: string,
  replaced: number | undefined,
  written: ObjectByKind[K] | SaveRefusal,
): ObjectByKind[K] {
  if (!isSaveRefusal(written)) return written;
  switch (written.refused) {
    case 'missing':
      throw new NotFoundError(
        `${d.label} ${replaced} to supersede not found for tenant ${tenantId}`,
      );
    case 'status':
      throw new ConflictError(
        `${d.label} ${replaced} is not active (status='${written.status}'); only active ${d.plural} can be superseded.`,
      );
    case 'raced':
      throw new ConflictError(
        `${d.label} ${replaced} could not be superseded (no longer active or self-reference).`,
      );
    case 'vanished':
      throw new Error(`failed to reload saved ${d.label} row`);
    case 'memory_missing':
      throw new NotFoundError(memoryNotFoundText(written.memoryId));
  }
}

/** Creates an object, or the version that replaces the one its options name, with its mirror
 * memory in one write. */
export async function saveObject<K extends SavableKind, W>(
  objects: Objects,
  d: SavableDescriptor<K, W>,
  site: ObjectSaveSite,
  opts: W,
): Promise<ObjectByKind[K]> {
  assertTenantId('saveObject', site.tenantId);
  const draft = d.draft(opts, site.now);
  return saved(
    d,
    site.tenantId,
    draft.supersedesId,
    await objects.saveObject(site.tenantId, d.kind, objectSave(site, d.kind, draft)),
  );
}
