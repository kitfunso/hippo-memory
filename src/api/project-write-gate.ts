import { ForbiddenError, memoryNotFoundText, NotFoundError } from '../base/errors/api-errors.js';
import type { MemoryEntry } from '../base/memory/entry.js';
import {
  assertGrantableScope,
  canReadScope,
  isPersonalScope,
  isQuarantineScope,
  readerReaches,
  RECALL_DEFAULT_DENY_SCOPES,
  scopeReaderOf,
} from '../base/scope/recall-scope.js';
import {
  assertCallerProject,
  projectId,
  projectNames,
  type ProjectRef,
} from '../base/scope/project-identity.js';
import { DeadlineError, deadlineMsOr, withDeadline } from '../base/util/deadline.js';
import { HttpError } from '../base/errors/http-errors.js';
import { type JsonValue, isJsonObject, isJsonString } from '../base/util/json.js';
import { errorFields, log } from '../base/util/log.js';
import { isStoreBusy } from '../base/util/store-blocked.js';
import { frozenActor } from './frozen-actor.js';
import type { Context } from './types.js';

const DEFAULT_REFUSAL = 'this caller may not write under this project';
const DEFAULT_GATE_DEADLINE_MS = 5000;
// A prompt waits on this gate, so it gets far less time than a write.
const READ_GATE_DEADLINE_MS = 250;

type GateContext = Pick<
  Context,
  'tenantId' | 'actor' | 'projectWriteGate' | 'projectWriteGateTimeoutMs'
>;
type RowGateContext = GateContext & Pick<Context, 'store' | 'signal'>;

type ProjectNames = { readonly name: string; readonly aliases?: readonly string[] } | null;

/** `home` is the scope the gate names for an open note, null when it names none. */
type Verdict =
  | { readonly admit: true; readonly home: string | null }
  | { readonly admit: false; readonly text: string };

export interface RowIdJudgement {
  readonly admitted: ReadonlySet<string>;
  readonly refused: ReadonlySet<string>;
}

/** Validates the caller's project, then asks the server's gate; no gate checks nothing. Returns
 * the scope the gate names for an open note, or null. */
export async function admitProjectWrite(
  ctx: GateContext,
  project: ProjectNames,
): Promise<string | null> {
  if (ctx.projectWriteGate === undefined) return null;
  if (project !== null) assertCallerProject(project);
  return homeOf(await askGate(ctx, project));
}

export async function admitOriginWrite(
  ctx: GateContext,
  origin: string | null | undefined,
): Promise<string | null> {
  if (ctx.projectWriteGate === undefined) return null;
  return homeOf(await askGate(ctx, savedProject(origin)));
}

function homeOf(verdict: Verdict): string | null {
  if (!verdict.admit) throw new ForbiddenError(verdict.text);
  return verdict.home;
}

/** The team scope of `project` for a read; null with no gate or project, a refusal, a failed gate
 * or a scope the caller cannot read. */
export async function projectHome(
  ctx: GateContext,
  project: ProjectRef | undefined,
): Promise<string | null> {
  if (ctx.projectWriteGate === undefined || project === undefined) return null;
  if (projectId(project) === '') return null;
  const named = project instanceof Object ? project : { name: project };
  try {
    const bounded = { ...ctx, projectWriteGateTimeoutMs: READ_GATE_DEADLINE_MS };
    const verdict = await askGate(bounded, named);
    // A gate may admit the writes of a person who holds no grant on the team scope.
    const home = verdict.admit ? verdict.home : null;
    return home !== null && canReadScope(ctx.actor, home) ? home : null;
  } catch (err) {
    // askGate logs each other failure, and the prompt must still answer.
    if (isStoreBusy(err)) log.warn('project write gate: store busy', errorFields(err));
    return null;
  }
}

/** Each other name the project goes by, so the gate judges every name whose readers see the write. */
function otherNames(project: ProjectNames): string[] {
  if (project === null) return [];
  const { name, aliases } = project;
  return projectNames({ name, legacyName: name, aliases }).filter((n) => n !== name);
}

/** A saved row keeps one project name and no other names. */
function savedProject(origin: string | null | undefined): ProjectNames {
  return origin ? { name: origin } : null;
}

async function askGate(ctx: GateContext, project: ProjectNames): Promise<Verdict> {
  const gate = ctx.projectWriteGate;
  if (gate === undefined) return { admit: true, home: null };
  const deadlineMs = deadlineMsOr(ctx.projectWriteGateTimeoutMs, DEFAULT_GATE_DEADLINE_MS);
  const actor = frozenActor(ctx.actor);
  const name = project?.name ?? null;
  const aliases = otherNames(project);
  let answer: unknown;
  try {
    answer = await withDeadline(deadlineMs, (signal) =>
      gate({ tenantId: ctx.tenantId, actor, project: name, aliases, signal }),
    );
  } catch (err) {
    if (err instanceof DeadlineError) {
      log.error(`project write gate: ${err.message}`, errorFields(err));
      throw new HttpError(503, 'project write gate unavailable');
    }
    if (isStoreBusy(err)) throw err;
    log.error('project write gate: the gate threw', errorFields(err));
    throw new Error('project write gate failed', { cause: err });
  }
  if (answer === null) return { admit: true, home: null };
  // SAFETY: a JS gate may return any value; the guards below check what it is.
  const value = answer as JsonValue;
  if (isJsonObject(value) && 'scope' in value) {
    return { admit: true, home: teamScope(value.scope) };
  }
  const text = isJsonString(value) ? value : '';
  return { admit: false, text: text === '' ? DEFAULT_REFUSAL : text };
}

/** A scope no team can hold is the gate's fault, so it answers 500 and never the caller's 400. */
function teamScope(scope: JsonValue | undefined): string {
  const text = isJsonString(scope) ? scope : '';
  try {
    assertGrantableScope(text, 'grant');
    // A grant accepts both, but recall hides them, so no team can hold them.
    const hidden = RECALL_DEFAULT_DENY_SCOPES.some((denied) => denied === text);
    if (hidden || isQuarantineScope(text)) throw new Error(`recall hides the scope ${text}`);
    return text;
  } catch (err) {
    log.error('project write gate: no team can hold the scope it answered', errorFields(err));
    throw new Error('project write gate failed', { cause: err });
  }
}

function rowProject(row: MemoryEntry): string | null {
  return row.originProject || null;
}

export async function admitRowWrite(
  ctx: RowGateContext,
  id: string,
  missing: string = memoryNotFoundText(id),
): Promise<{ readonly row: MemoryEntry; readonly home: string | null } | undefined> {
  if (ctx.projectWriteGate === undefined) return undefined;
  const [row] = await ctx.store.entriesByIds([id], ctx.tenantId);
  if (row === undefined || !readerReaches(scopeReaderOf(ctx.actor), row.scope)) {
    throw new NotFoundError(missing);
  }
  if (isPersonalScope(row.scope)) return { row, home: null };
  return { row, home: homeOf(await askGate(ctx, savedProject(rowProject(row)))) };
}

export async function judgeRowIds(
  ctx: RowGateContext,
  ids: readonly string[],
): Promise<RowIdJudgement | undefined> {
  if (ctx.projectWriteGate === undefined) return undefined;
  const admitted = new Set<string>();
  const refused = new Set<string>();
  if (ids.length === 0) return { admitted, refused };
  const rows = new Map(
    (await ctx.store.entriesByIds(ids, ctx.tenantId)).map((row) => [row.id, row]),
  );
  const reader = scopeReaderOf(ctx.actor);
  const groups = new Map<string | null, string[]>();
  for (const id of new Set(ids)) {
    const row = rows.get(id);
    if (row === undefined || !readerReaches(reader, row.scope)) continue;
    if (isPersonalScope(row.scope)) {
      admitted.add(id);
      continue;
    }
    const project = rowProject(row);
    const members = groups.get(project);
    if (members === undefined) groups.set(project, [id]);
    else members.push(id);
  }
  for (const [project, members] of groups) {
    ctx.signal?.throwIfAborted();
    const verdict = (await askGate(ctx, savedProject(project))).admit ? admitted : refused;
    for (const id of members) verdict.add(id);
  }
  return { admitted, refused };
}
