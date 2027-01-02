// What an id leads to for one caller: its memory, or where the words went after it left active memory.
import type { StoreWith } from '../../base/ports/store.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { copyKeptAs } from '../../base/records/audit-report.js';
import { inGlobalStore, type ProjectRef } from '../../base/scope/project-identity.js';
import { recallProjectAdmits } from '../../base/scope/read-admission.js';
import { canReadScope } from '../../base/scope/recall-scope.js';
import { isWithheld } from '../private-reads.js';
import { sharedStoreOf, type Context } from '../types.js';

export interface ReachedMemory {
  readonly entry: MemoryEntry;
  /** Whether it sits in the global store beside the caller's own, which no write by id changes. */
  readonly inGlobal: boolean;
}

/** Where the words of an id went: `id` is the last memory in reach on that way. */
export type WordsNow =
  /** `copy` holds the words themselves; `id` differs when newer words replaced it. */
  | { readonly kind: 'held'; readonly id: string; readonly copy: string }
  /** `newer` replaced it before it was set aside, so a restore alone does not make recall show it. */
  | {
      readonly kind: 'asleep';
      readonly id: string;
      readonly inGlobal: boolean;
      readonly newer?: string;
    };

interface Asleep {
  readonly at: Extract<WordsNow, { kind: 'asleep' }>;
  readonly supersededBy: string | null | undefined;
}

// Stored links can form a ring or a long chain, and each step reads the store.
const MAX_STEPS = 20;

type ReachStore = StoreWith<never, 'projectTags'>;

interface StoreInReach {
  readonly store: ReachStore;
  readonly inGlobal: boolean;
  readonly reader: ProjectRef | undefined;
}

/** The caller's own store, then the global one beside it. */
function storesOf(ctx: Context, project: ProjectRef | undefined): StoreInReach[] {
  const own = { store: ctx.store, inGlobal: false, reader: project };
  const beside = sharedStoreOf(ctx) ? undefined : ctx.reach?.global;
  if (beside === undefined) return [own];
  // A store folder's own project admits every row of that folder, so the global store takes its shared name.
  const reader = project === undefined ? undefined : inGlobalStore(project);
  return [own, { store: beside.store, inGlobal: true, reader }];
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
  for (const { store, inGlobal, reader } of storesOf(ctx, project)) {
    const [entry] = await store.entriesByIds([id], ctx.tenantId);
    if (entry !== undefined) return admits(ctx, entry, reader) ? { entry, inGlobal } : null;
  }
  return null;
}

async function asleepInReach(
  ctx: Context,
  id: string,
  project: ProjectRef | undefined,
): Promise<Asleep | null> {
  for (const { store, inGlobal, reader } of storesOf(ctx, project)) {
    const [slept] =
      (await store.projectTags?.dormantWhere({ tenantId: ctx.tenantId, ids: [id] })) ?? [];
    if (!slept) continue;
    if (!admits(ctx, slept.entry, reader)) return null;
    const at = { kind: 'asleep', id, inGlobal: inGlobal || ctx.reach?.isGlobal === true } as const;
    return { at, supersededBy: slept.entry.supersededBy };
  }
  return null;
}

/** The copy that stayed when a sleep removed `id`. No proof of reach: the caller must look the answer up. */
async function keptCopyOf(ctx: Context, id: string): Promise<string | undefined> {
  const { tenantId } = ctx;
  for (const { store } of storesOf(ctx, undefined)) {
    const rows = await store.auditLog.listAuditEvents({ tenantId, op: 'forget', targetId: id });
    // An integrator's store may not know targetId and answer with every row.
    const kept = rows.filter((row) => row.targetId === id).map((row) => copyKeptAs(row.metadata));
    const found = kept.find((k) => k !== undefined);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Follows `id` through each replacement and removed copy to where its words are now. Each step must be in the
 * caller's reach, so a null never tells whether a memory out of reach is there. */
export async function wordsNow(
  ctx: Context,
  id: string,
  project: ProjectRef | undefined,
): Promise<WordsNow | null> {
  const seen = new Set<string>();
  let last: WordsNow | null = null;
  let asleep: Asleep['at'] | undefined;
  let copy: string | undefined;
  let next: string | null | undefined = id;
  while (next && !seen.has(next) && seen.size < MAX_STEPS) {
    const at: string = next;
    seen.add(at);
    const reached = await memoryInReach(ctx, at, project);
    if (reached === null) {
      const slept = await asleepInReach(ctx, at, project);
      asleep ??= slept?.at;
      next = slept === null ? await keptCopyOf(ctx, at) : slept.supersededBy;
    } else {
      copy ??= at;
      last = { kind: 'held', id: at, copy };
      next = reached.entry.supersededBy;
      if (asleep !== undefined) asleep = { ...asleep, newer: at };
    }
  }
  return asleep ?? last;
}

/** The newest memory in reach that replaced `entry`. Null when that one is hidden, deleted or set aside: the caller
 * cannot tell these apart. */
export async function newerInReach(
  ctx: Context,
  entry: MemoryEntry,
  project: ProjectRef | undefined,
): Promise<string | null> {
  if (!entry.supersededBy) return null;
  const now = await wordsNow(ctx, entry.supersededBy, project);
  return (now?.kind === 'held' ? now.id : now?.newer) ?? null;
}
