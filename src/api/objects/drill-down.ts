// DAG drill-down from a summary to its children.

import type { SummaryDescendants } from '../../base/ports/store.js';
import { estimateTokens } from '../../base/util/token-text.js';
import { leadInField, shownText } from '../../base/memory/lead-in.js';
import { savedOnField } from '../../base/memory/saved-day.js';
import { untrustedField, type UntrustedKind } from '../../domain/trust/instruction-detect.js';
import { DAG_LEVEL, type MemoryEntry } from '../../base/memory/entry.js';
import { personalScopeOf } from '../../base/scope/recall-scope.js';
import {
  descendantAdmits,
  type DescendantAdmission,
  recallProjectAdmits,
} from '../../base/scope/read-admission.js';
import { nameFilterProject } from '../../base/scope/project-identity.js';
import type { CallerProject } from '../prompt-hook.js';
import type { ContextWith } from '../types.js';
import { notePrivateRead } from '../private-reads.js';
import { DEFAULT_DRILL_DOWN_LIMIT } from '../../base/util/limits.js';

export { DEFAULT_DRILL_DOWN_LIMIT };
export const MAX_DRILL_DOWN_DEPTH = 10;

export interface DrillDownOptions {
  /** Cap on number of children returned. Default 50. */
  limit?: number;
  /** Token budget: children append in created order until the next would exceed it (cost:
   * printed line under `cost`, else ceil(content.length / 4)). For depth > 1 the budget is
   * global and cumulative, not per level. */
  budget?: number;
  /** Levels to walk down (default 1 = direct children); capped at MAX_DRILL_DOWN_DEPTH. BFS
   * dedups with a visited Set, defensive against shared-child anomalies. */
  depth?: number;
  cost?: DrillDownCost;
  project?: CallerProject;
}

export interface DrillDownSummary {
  id: string;
  content: string;
  descendantCount: number;
  earliestAt: string | null;
  latestAt: string | null;
  /** Set on an untrusted row, so a text reader frames it. */
  untrusted?: UntrustedKind;
}
export interface DrillDownChild {
  id: string;
  content: string;
  /** The conversation text that led into the memory; absent when unset. */
  leadIn?: string;
  layer: string;
  dagLevel: number;
  created: string;
  /** The day its words were saved; absent when hippo does not know it. */
  savedOn?: string;
  /** Set on an untrusted row, so a text reader frames it. */
  untrusted?: UntrustedKind;
}

// Absent, the budget pays for child content alone. `fixed` gets the largest child count the heading
// can print.
export interface DrillDownCost {
  child: (c: DrillDownChild) => number;
  fixed: (summary: DrillDownSummary, widest: number) => number;
}

export interface DrillDownResult {
  summary: DrillDownSummary;
  children: DrillDownChild[];
  totalChildren: number;
  truncated: boolean;
}

/** `not_found` covers missing, wrong-tenant AND scope-blocked, because distinguishing
 * scope_blocked leaked private-row existence to no-scope callers. `not_drillable`: the id is a
 * leaf row (level 0/1), which the caller can act on. */
export interface DrillDownFailure {
  failure: 'not_found' | 'not_drillable';
}

export type DrillDownOutcome = DrillDownResult | DrillDownFailure;

/** One step down the DAG from a level-2+ summary to its direct children (the way back from
 * `recall(... summarizeOverflow: true)` substitutions). Only `ctx.tenantId` summaries are
 * reachable; children get recall's scope filter. Returns `DrillDownResult` or `{failure}`; HTTP
 * maps `not_drillable` to 422. */
export async function drillDown(
  ctx: ContextWith<'dagReads'>,
  summaryId: string,
  opts: DrillDownOptions = {},
): Promise<DrillDownOutcome> {
  const limit = opts.limit ?? DEFAULT_DRILL_DOWN_LIMIT;
  // The cap bounds the walk on a pathologically deep tree; CLI, HTTP and MCP reject invalid values
  // before this.
  const depth = Math.max(1, Math.min(Math.trunc(opts.depth ?? 1), MAX_DRILL_DOWN_DEPTH));
  const admit: DescendantAdmission = {
    ownScope: personalScopeOf(ctx.actor) ?? undefined,
    grants: ctx.actor.scopes,
    project: nameFilterProject(opts.project),
  };
  const pastLimit = Math.floor(limit) + 1;
  const walked = await ctx.store.dagReads.summaryWithDescendants(ctx.tenantId, summaryId, {
    depth,
    admit,
    // A leaf answers not_drillable, so nothing under it is read.
    minSummaryLevel: DAG_LEVEL.topic,
    page: limit >= 0 && Number.isSafeInteger(pastLimit) ? { rows: pastLimit } : undefined,
  });
  // No unscoped cross-tenant probe: the tenant-scoped miss covers "missing" and "in another tenant"
  // alike, because telling them apart would leak existence to unauthorised tenants.
  if (!walked) return { failure: 'not_found' };
  // A distinguishable "scope_blocked" would tell a no-scope caller "this row exists, just not for
  // you", the existence leak the HTTP 404 collapse prevents.
  if (
    !descendantAdmits(walked.summary, admit) ||
    !recallProjectAdmits(walked.summary, opts.project)
  ) {
    return { failure: 'not_found' };
  }
  if (!isDrillable(walked.summary)) return { failure: 'not_drillable' };
  const result = drillResult(walked, opts, limit);
  // A child in the reply has no scope, so the shown ones are found among the walked rows by id.
  const shown = new Set(result.children.map((c) => c.id));
  const rows = walked.levels.flat().filter((row) => shown.has(row.id));
  await notePrivateRead(ctx, [walked.summary, ...rows]);
  return result;
}

function isDrillable(row: MemoryEntry): boolean {
  return (row.dagLevel ?? 0) >= DAG_LEVEL.topic;
}

function drillResult(
  { summary, levels, sizes: counted }: SummaryDescendants,
  opts: DrillDownOptions,
  limit: number,
): DrillDownResult {
  const collected = levels.flat();
  const sizes = counted ?? levels.map((level) => level.length);
  const total = sizes.reduce((sum, n) => sum + n, 0);
  const summaryOut: DrillDownSummary = {
    id: summary.id,
    content: summary.content,
    ...untrustedField(summary.tags),
    // The stored direct-child count; the fallback counts level-0 children, never the whole depth-N
    // walk.
    descendantCount: summary.descendantCount ?? sizes[0] ?? 0,
    earliestAt: summary.earliestAt ?? null,
    latestAt: summary.latestAt ?? null,
  };
  const all: DrillDownChild[] = collected.map((c) => ({
    id: c.id,
    content: c.content,
    ...leadInField(c),
    ...untrustedField(c.tags),
    layer: c.layer,
    dagLevel: c.dagLevel ?? 0,
    created: c.created,
    ...savedOnField(c),
  }));

  const fixed = opts.budget !== undefined ? (opts.cost?.fixed(summaryOut, total) ?? 0) : 0;
  const { children, truncated } = capChildren(all, fixed, opts, limit);

  return {
    summary: summaryOut,
    children,
    // totalChildren is the BFS-collected count, cumulative across levels (equals the
    // direct-children count at depth=1).
    totalChildren: total,
    truncated,
  };
}

interface CappedChildren {
  children: DrillDownChild[];
  truncated: boolean;
}

/** Global cumulative token budget first, then the `limit` cap. */
function capChildren(
  all: DrillDownChild[],
  fixed: number,
  opts: DrillDownOptions,
  limit: number,
): CappedChildren {
  let children = all;
  let truncated = false;
  if (opts.budget !== undefined) {
    const out: DrillDownChild[] = [];
    let used = 0;
    const room = opts.budget - fixed;
    for (const c of all) {
      const t = opts.cost ? opts.cost.child(c) : estimateTokens(shownText(c));
      if (out.length > 0 && used + t > room) {
        truncated = true;
        break;
      }
      out.push(c);
      used += t;
    }
    children = out;
  }
  if (children.length > limit) {
    children = children.slice(0, limit);
    truncated = true;
  }
  return { children, truncated };
}
