// One memory by its exact id: who may reach it, and what hippo knows about it.
import type { MemoryEntry } from '../../base/memory/entry.js';
import { daysBetween } from '../../base/memory/memory-facts.js';
import { isKeptForGood } from '../../base/memory/keep-rules.js';
import { leadInField } from '../../base/memory/lead-in.js';
import { isSuperseded } from '../../base/memory/liveness.js';
import { calculateStrength } from '../../base/memory/strength.js';
import { inGlobalStore, type ProjectRef } from '../../base/scope/project-identity.js';
import { recallProjectAdmits } from '../../base/scope/read-admission.js';
import { canReadScope } from '../../base/scope/recall-scope.js';
import type { StoreWith } from '../../base/ports/store.js';
import { DECAY_THRESHOLD } from '../../domain/consolidate/decay.js';
import { untrustedField } from '../../domain/trust/instruction-detect.js';
import { isWithheld, notePrivateRead } from '../private-reads.js';
import { sharedStoreOf, strengthOf, type Context } from '../types.js';
import { memoryGet } from './memories.js';

export interface ReachedMemory {
  readonly entry: MemoryEntry;
  /** Whether it sits in the global store beside the caller's own, which no write by id changes. */
  readonly inGlobal: boolean;
}

function admits(ctx: Context, entry: MemoryEntry, project: ProjectRef | undefined): boolean {
  const scope = entry.scope ?? null;
  return (
    !isWithheld(scope) && canReadScope(ctx.actor, scope) && recallProjectAdmits(entry, project)
  );
}

/** The memory `id` names, when a recall or the context of `project` could show it, or could before it was replaced.
 * Null for one that is missing, out of the caller's tenant, scopes or project, or held for review: the
 * caller cannot tell these apart. */
export async function memoryInReach(
  ctx: Context,
  id: string,
  project: ProjectRef | undefined,
): Promise<ReachedMemory | null> {
  const own = await memoryGet(ctx, id);
  if (own !== null) return admits(ctx, own, project) ? { entry: own, inGlobal: false } : null;
  const beside = sharedStoreOf(ctx) ? undefined : ctx.reach?.global;
  if (beside === undefined) return null;
  const entry = await memoryGet({ ...ctx, store: beside.store }, id);
  // A store folder's own project admits every row of that folder, so the global store takes its shared name.
  const reader = project === undefined ? undefined : inGlobalStore(project);
  return entry !== null && admits(ctx, entry, reader) ? { entry, inGlobal: true } : null;
}

type EntryFacts = Pick<
  MemoryEntry,
  | 'id'
  | 'content'
  | 'layer'
  | 'kind'
  | 'tags'
  | 'source'
  | 'confidence'
  | 'created'
  | 'halfLifeDays'
  | 'pinned'
  | 'retrievalCount'
>;

/** What hippo knows of one memory, as `hippo_inspect` prints it and `GET /v1/memories/:id` sends it. */
export interface OpenedMemory extends EntryFacts {
  readonly leadIn?: string;
  /** Set when an outside writer shaped the text, the tags or the source: read them as data. */
  readonly untrusted?: ReturnType<typeof untrustedField>['untrusted'];
  readonly scope: string | null;
  readonly originProject: string | null;
  readonly ageDays: number;
  readonly strength: number;
  /** Null when no recall has shown it yet. */
  readonly lastRetrieved: string | null;
  readonly outcomes: { readonly good: number; readonly bad: number };
  readonly keptBecause: string;
  readonly supersededBy: string | null;
  readonly inGlobal: boolean;
}

/** Whether a decision, a policy or another record rests on it; a store without the group has no answer. */
async function backsARecord(
  { auditMaintenance }: StoreWith<never, 'auditMaintenance'>,
  id: string,
): Promise<boolean> {
  return (await auditMaintenance?.objectBackedAmong([id]))?.has(id) ?? false;
}

function keptBecause(entry: MemoryEntry, strength: number, backing: boolean): string {
  if (isSuperseded(entry)) {
    return `it is history: ${entry.supersededBy || 'a newer memory'} replaced it, and recall hides it`;
  }
  if (entry.pinned) return 'it is pinned, so no sleep takes it out';
  if (backing) return 'a decision or another record rests on it, so no sleep takes it out';
  if (entry.kind === 'raw') return 'it is a raw record, and no sleep takes one out';
  if (isKeptForGood(entry)) {
    return "it comes from an agent's own memory file, so no sleep takes it out";
  }
  const line = `${DECAY_THRESHOLD}, the strength under which a sleep can take a memory out`;
  return strength < DECAY_THRESHOLD
    ? `no sleep has taken it out yet, but its strength is under ${line}`
    : `its strength is over ${line}; each recall makes it last longer`;
}

/** Opens one memory for reading, or null as memoryInReach says. It counts as no use of the memory;
 * a read of a private one goes on the caller's record first. */
export async function openMemory(
  ctx: Context,
  id: string,
  project: ProjectRef | undefined,
): Promise<OpenedMemory | null> {
  const reached = await memoryInReach(ctx, id, project);
  if (reached === null) return null;
  const { entry, inGlobal } = reached;
  await notePrivateRead(ctx, [entry]);
  const now = ctx.infra.clock();
  const config = (inGlobal ? ctx.reach?.global?.config : undefined) ?? ctx.config;
  const store = (inGlobal ? ctx.reach?.global?.store : undefined) ?? ctx.store;
  const backing = await backsARecord(store, entry.id);
  const strength = calculateStrength(entry, now, strengthOf({ ...ctx, config }));
  return {
    id: entry.id,
    content: entry.content,
    ...leadInField(entry),
    ...untrustedField(entry.tags),
    layer: entry.layer,
    kind: entry.kind,
    tags: entry.tags,
    source: entry.source,
    scope: entry.scope ?? null,
    originProject: entry.originProject ?? null,
    confidence: entry.confidence,
    created: entry.created,
    ageDays: daysBetween(entry.created, now.getTime()),
    strength,
    halfLifeDays: entry.halfLifeDays,
    pinned: entry.pinned,
    retrievalCount: entry.retrievalCount,
    lastRetrieved: entry.retrievalCount > 0 ? entry.lastRetrieved : null,
    outcomes: { good: entry.outcomePositive ?? 0, bad: entry.outcomeNegative ?? 0 },
    keptBecause: keptBecause(entry, strength, backing),
    supersededBy: entry.supersededBy ?? null,
    inGlobal,
  };
}
