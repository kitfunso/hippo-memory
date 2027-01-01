// The dashboard drawer's detail of one memory, read fresh through the api and stamped with the id
// the client holds.
import { calculateStrength, type StrengthModel } from '../../base/memory/strength.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { leadInField } from '../../base/memory/lead-in.js';
import { isLiveMemory } from '../../base/scope/live-memory.js';
import { canReadScope } from '../../base/scope/recall-scope.js';
import { memoryFacts } from '../../base/memory/memory-facts.js';
import { parseMemoryId } from '../../base/memory/memory-id.js';
import { round1 } from '../../base/util/format.js';
import type { RequiredStore } from '../../base/ports/store.js';
import type { MemoryConflict } from '../../base/ports/store/conflicts.js';
import type { DashboardReads } from '../../base/ports/store/dashboard-reads.js';
import { memoryGet } from '../memories/memories.js';
import { sharedStoreOf, strengthOf, type Actor, type Context } from '../types.js';
import { BANDS, LAYERS, projectIdentity, round3 } from './live.js';
import { memorySourceOf, type ChatFileHere } from './memory-source.js';
import type { SnapshotClock } from './snapshot-clock.js';
import type { MemoryConflictDetail, MemoryDetail } from './types.js';

/** The reads a detail takes beyond the memory's own row. */
export type DetailReads = Pick<DashboardReads, 'openConflictsOf' | 'hasVector'>;

/** What the reader thread holds for the details it answers. */
export interface DetailView {
  readonly reads: DetailReads;
  readonly clock: SnapshotClock;
  /** The host's look for a chat's file, as the api reads no files. */
  readonly chatFileHere: ChatFileHere;
}

interface OpenConflictsOfOptions {
  readonly reads: DetailReads;
  readonly actor: Actor;
  readonly tenantId: string;
  readonly entry: MemoryEntry;
  readonly at: { readonly nowMs: number; readonly strength: StrengthModel };
}

async function openConflictsOf(
  store: Pick<RequiredStore, 'entriesByIds'>,
  { reads, actor, tenantId, entry, at }: OpenConflictsOfOptions,
): Promise<MemoryConflictDetail[]> {
  const conflicts = (await reads.openConflictsOf(tenantId, parseMemoryId(entry.id))).map(
    (row) => row.conflict,
  );
  const otherId = (c: MemoryConflict): string =>
    c.memoryAId === entry.id ? c.memoryBId : c.memoryAId;
  const others = new Map<string, MemoryEntry>();
  for (const other of await store.entriesByIds([...new Set(conflicts.map(otherId))], tenantId)) {
    others.set(other.id, other);
  }
  const out: MemoryConflictDetail[] = [];
  for (const c of conflicts) {
    const other = others.get(otherId(c));
    if (!other || !isLiveMemory(other) || !canReadScope(actor, other.scope)) continue;
    const strength = round3(calculateStrength(other, new Date(at.nowMs), at.strength));
    out.push({
      id: c.id,
      reason: c.reason,
      score: c.score,
      other: { id: other.id, content: other.content, strength, retrievals: other.retrievalCount },
    });
  }
  return out;
}

interface MemoryDetailOptions {
  readonly snapshotId: number;
  readonly nowMs: number;
  readonly strength: StrengthModel;
}

interface BuildMemoryDetailOptions {
  readonly reads: DetailReads;
  readonly actor: Actor;
  readonly tenantId: string;
  readonly entry: MemoryEntry;
  readonly options: MemoryDetailOptions;
  readonly chats: { readonly shared: boolean; readonly chatFileHere: ChatFileHere };
}

/** Full detail read fresh from the store, so the drawer is current inside the coalescing window. */
async function buildMemoryDetail(
  store: Pick<RequiredStore, 'entriesByIds'>,
  { reads, actor, tenantId, entry, options, chats }: BuildMemoryDetailOptions,
): Promise<MemoryDetail> {
  const { snapshotId, nowMs, strength } = options;
  const f = memoryFacts(entry, nowMs, strength);
  const project = projectIdentity(entry.originProject);
  return {
    snapshotId,
    id: entry.id,
    content: entry.content,
    ...leadInField(entry),
    layer: LAYERS[f.layer],
    band: BANDS[f.band],
    tags: entry.tags,
    strength: round3(f.strength),
    strength7d: round3(f.strength7d),
    strength30d: round3(f.strength30d),
    halfLifeDays: entry.halfLifeDays,
    retrievals: entry.retrievalCount,
    lastRetrieved: entry.lastRetrieved,
    created: entry.created,
    source: await memorySourceOf(entry, { store, actor, tenantId, ...chats }),
    ageDays: round1(f.ageDays),
    schemaFit: entry.schemaFit,
    valence: entry.emotionalValence,
    confidence: f.confidence,
    agedOut: f.agedOut,
    pinned: entry.pinned,
    wrong: f.wrong,
    projectKey: project.key,
    projectName: project.name,
    scope: entry.scope,
    tenant: entry.tenantId,
    kind: entry.kind,
    embedded: await reads.hasVector(entry.id),
    conflicts: await openConflictsOf(store, {
      reads,
      actor,
      tenantId,
      entry,
      at: { nowMs, strength },
    }),
  };
}

/** The detail of a live memory of the Context's tenant, or null when the tenant holds no live
 * row with that id. */
export async function dashboardMemoryDetail(
  ctx: Context,
  view: DetailView,
  id: string,
  at: { readonly fresh: boolean; readonly nowMs: number },
): Promise<MemoryDetail | null> {
  const entry = await memoryGet(ctx, id);
  if (entry === null || !isLiveMemory(entry) || !canReadScope(ctx.actor, entry.scope)) return null;
  const { id: snapshotId } = await view.clock.at(ctx.tenantId, at.fresh);
  const options = { snapshotId, nowMs: at.nowMs, strength: strengthOf(ctx) };
  return buildMemoryDetail(ctx.store, {
    reads: view.reads,
    actor: ctx.actor,
    tenantId: ctx.tenantId,
    entry,
    options,
    chats: { shared: sharedStoreOf(ctx), chatFileHere: view.chatFileHere },
  });
}

/** What a dashboard write reports: whether it committed, and the live entry it acted on, if any. */
export interface DashboardWrite {
  readonly changed: boolean;
  readonly entry?: MemoryEntry;
}

/** Drops the held stamp after a committed write, then the detail of the entry it acted on,
 * stamped with the last id so the panels refetch on the next read; null when the write names no
 * entry. */
export async function dashboardDetailAfterWrite(
  ctx: Context,
  view: DetailView,
  write: DashboardWrite,
  nowMs: number,
): Promise<MemoryDetail | null> {
  if (write.changed) view.clock.invalidate();
  if (write.entry === undefined) return null;
  const options = { snapshotId: view.clock.currentId(), nowMs, strength: strengthOf(ctx) };
  return buildMemoryDetail(ctx.store, {
    reads: view.reads,
    actor: ctx.actor,
    tenantId: ctx.tenantId,
    entry: write.entry,
    options,
    chats: { shared: sharedStoreOf(ctx), chatFileHere: view.chatFileHere },
  });
}
