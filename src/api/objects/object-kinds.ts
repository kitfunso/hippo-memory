// What only one typed-object kind does: an incident's open and resolve, the policies in force at a
// date, the skills export, a brief built from its repo's receipts, and the memory a new decision
// replaces.
import type { Incident, Policy, ProjectBrief } from '../../base/records/object-types.js';
import { MAX_CUSTOMER_LEN, MAX_NOTE_LEN } from '../../domain/objects/customer-notes.js';
import { MAX_SHORT_FIELD_LEN } from '../../base/util/limits.js';
import { resolveActiveDecisionIdByMemory } from '../../domain/objects/decisions.js';
import {
  linkedMemoryMissing,
  openIncident,
  resolveOpenIncident,
  type SaveIncidentOptions,
} from '../../domain/objects/incidents.js';
import { policiesAsOf } from '../../domain/objects/policies.js';
import { MAX_PROCESS_STEP_LEN, MAX_PROCESS_STEPS } from '../../domain/objects/processes.js';
import {
  briefFromReceipts,
  MAX_BRIEF_SUMMARY_LEN,
  MAX_REPO_LEN,
  refreshWrite,
  type BriefDigest,
} from '../../domain/objects/project-briefs.js';
import {
  MAX_SKILL_INSTRUCTIONS_LEN,
  MAX_SKILL_NAME_LEN,
  MAX_SKILL_TRIGGER_LEN,
  skillsMarkdown,
} from '../../domain/objects/skills.js';
import type { ContextWith } from '../types.js';
import type { RemovalReport } from '../memories/removal.js';
import { objectCreate, taggedFrom, type WriteOrigin } from './objects.js';
import type { MemoryId } from '../../base/memory/memory-id.js';
import { canReadScope } from '../../base/scope/recall-scope.js';

export type { BriefDigest } from '../../domain/objects/project-briefs.js';
export type { SaveIncidentOptions } from '../../domain/objects/incidents.js';

/** The field caps a route checks before it saves, so an over-long field answers 400 before the
 * store is asked. */
export const OBJECT_CAPS = {
  customer: MAX_CUSTOMER_LEN,
  note: MAX_NOTE_LEN,
  noteChange: MAX_SHORT_FIELD_LEN,
  repo: MAX_REPO_LEN,
  briefSummary: MAX_BRIEF_SUMMARY_LEN,
  briefChange: MAX_SHORT_FIELD_LEN,
  processSteps: MAX_PROCESS_STEPS,
  processStep: MAX_PROCESS_STEP_LEN,
  skillName: MAX_SKILL_NAME_LEN,
  skillInstructions: MAX_SKILL_INSTRUCTIONS_LEN,
  skillTrigger: MAX_SKILL_TRIGGER_LEN,
} as const;

/** Refuses a link to a memory the caller could not read by its id; every store gets this one gate. */
async function assertLinkable(ctx: ContextWith<'objects'>, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const rows = await ctx.store.entriesByIds(ids, ctx.tenantId);
  const readable = new Set(rows.filter((r) => canReadScope(ctx.actor, r.scope)).map((r) => r.id));
  const missing = ids.find((id) => !readable.has(id));
  if (missing !== undefined) throw linkedMemoryMissing(missing, ctx.tenantId);
}

/** Opens an incident as the caller; a linked memory out of the caller's reach refuses the whole
 * write. */
export async function incidentOpen(
  ctx: ContextWith<'objects'>,
  write: SaveIncidentOptions,
  origin?: WriteOrigin,
): Promise<Incident> {
  const { defaultHalfLifeDays } = ctx.config;
  const tagged = taggedFrom(write, origin);
  await assertLinkable(ctx, write.linkedMemoryIds ?? []);
  return openIncident(ctx.store.objects, {
    baseHalfLifeDays: defaultHalfLifeDays,
    tenantId: ctx.tenantId,
    opts: tagged,
    by: {
      actor: ctx.actor.subject,
      now: ctx.infra.clock(),
    },
  });
}

/** Moves an open incident to resolved as the caller. */
export function incidentResolve(
  ctx: ContextWith<'objects'>,
  id: number,
  resolutionText: string,
): Promise<Incident> {
  return resolveOpenIncident(ctx.store.objects, {
    tenantId: ctx.tenantId,
    id,
    resolutionText,
    by: {
      actor: ctx.actor.subject,
      now: ctx.infra.clock(),
    },
  });
}

/** The caller's policies in force at `date`, optionally one policy's versions only. */
export function policiesInForce(
  ctx: ContextWith<'objects'>,
  date: string,
  opts: { readonly name?: string },
): Promise<Policy[]> {
  return policiesAsOf(ctx.store.objects, ctx.tenantId, date, { name: opts.name });
}

/** The caller's active skills as one AGENTS.md block; empty when there are none. */
export function skillsExport(ctx: ContextWith<'objects'>): Promise<string> {
  return skillsMarkdown(ctx.store.objects, ctx.tenantId);
}

/** The brief a refresh of `repo` would save, without saving it. */
export function briefDigest(ctx: ContextWith<'objects'>, repo: string): Promise<BriefDigest> {
  return briefFromReceipts(ctx.store.objects, ctx.tenantId, repo);
}

/** Saves a new version of the repo's brief from its receipts, as the caller. */
export async function briefRefresh(
  ctx: ContextWith<'objects'>,
  repo: string,
): Promise<ProjectBrief & RemovalReport> {
  const write = await refreshWrite(ctx.store.objects, ctx.tenantId, repo);
  return objectCreate(ctx, 'project_brief', write);
}

/** The active decision whose mirror is `memoryId`, or null: what the CLI's `--supersedes
 * <memory-id>` names. */
export function decisionIdByMemory(
  ctx: ContextWith<'objects'>,
  memoryId: MemoryId,
): Promise<number | null> {
  return resolveActiveDecisionIdByMemory(ctx.store.objects, ctx.tenantId, memoryId);
}
