// Which project a context read is for, decided from the facts of the request.
import { dirname, resolve } from 'node:path';
import { assertCallerProject, inGlobalStore } from '../../base/scope/project-identity.js';
import { sharedStoreOf, type Context } from '../types.js';
import type { CallerProject } from '../prompt-hook.js';
import { readsCrossProject } from './context-plan.js';

/** What a request says about its project: the store folder it reached, and the `project` and
 * `alias` it named. */
export interface ProjectFacts {
  readonly storeDir: string;
  readonly project: string | null;
  readonly aliases: readonly string[];
}

/**
 * A shared store's folder is no caller's project, so the caller names it; with none, contextGet
 * refuses. Any other store is the project of the folder it sits in.
 */
export function contextProjectFor(
  ctx: Context,
  { storeDir, project, aliases }: ProjectFacts,
): CallerProject {
  if (!sharedStoreOf(ctx)) return ctx.infra.machine.projectIdentity(dirname(resolve(storeDir)));
  if (project === null) return { name: '', legacyName: '' };
  assertCallerProject({ name: project, aliases });
  return { name: project, legacyName: project, aliases: [...aliases] };
}

/** The project a recall keeps to by the rule of context. Undefined reads every project, as a caller
 * in no project does. */
export function recallProjectFor(
  ctx: Context,
  project: CallerProject,
  crossProject: boolean,
): CallerProject | undefined {
  if (project.name === '') return undefined;
  const shared = sharedStoreOf(ctx);
  if (readsCrossProject(ctx, { currentProject: project, crossProject }, shared)) return undefined;
  if (shared) return project;
  return ctx.reach?.isGlobal
    ? { ...project, ...inGlobalStore(project) }
    : { ...project, inOwnStore: true };
}
