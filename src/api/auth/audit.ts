// Audit log queries and retention, and the memory-quality audit with its repair passes.

import {
  auditMemories,
  PROTECTED_ROWS,
  type AuditIssue,
  type AuditResult,
} from '../../base/memory/memory-audit.js';
import type { AuditMaintenance } from '../../base/ports/store.js';
import { DAY_MS } from '../../base/util/time.js';
import { keysetPage, type KeysetPosition } from '../../base/util/keyset.js';
import type { Context, ContextWith } from '../types.js';
import { memoryPages } from '../memories/memories.js';
import type { AuditEvent } from '../../base/ports/store/types.js';
import type { AuditOp } from '../../base/records/audit-ops.js';
import { auditRowsRead, type QualityRepairResult } from '../../base/ports/store/audit.js';
import { encodeCursor } from '../cursor.js';

export interface AuditListOptions {
  op?: AuditOp;
  /** ISO timestamp lower bound. */
  since?: string;
  limit?: number;
  /** Resume after this row: the (ts, id) position the previous page ended on. */
  after?: KeysetPosition;
}

export async function auditList(ctx: Context, opts: AuditListOptions): Promise<AuditEvent[]> {
  const actor = ctx.actor.role === 'admin' ? undefined : ctx.actor.subject;
  const rows = await ctx.store.auditLog.listAuditEvents({
    tenantId: ctx.tenantId,
    op: opts.op,
    since: opts.since,
    limit: opts.limit,
    after: opts.after,
    actor,
  });
  if (actor !== undefined && rows.some((e) => e.actor !== actor || e.tenantId !== ctx.tenantId)) {
    throw new Error('audit store ignored the actor or tenant filter');
  }
  return rows;
}

export interface AuditPageOptions {
  op?: AuditOp;
  since?: string;
  limit: number;
  after?: KeysetPosition;
}

export type AuditPageRow = Omit<AuditEvent, 'id'> & { readonly id?: number };

export interface AuditPage {
  readonly items: readonly AuditPageRow[];
  readonly nextCursor: string | null;
}

export async function auditPage(ctx: Context, opts: AuditPageOptions): Promise<AuditPage> {
  return ctx.actor.role === 'admin' ? adminPage(ctx, opts) : ownRowsPage(ctx, opts);
}

async function adminPage(ctx: Context, opts: AuditPageOptions): Promise<AuditPage> {
  const rows = await auditList(ctx, { ...opts, limit: opts.limit + 1 });
  const page = keysetPage(rows, opts.limit, (row) => ({ key: row.ts, id: row.id }));
  return { items: page.rows, nextCursor: page.next === null ? null : encodeCursor(page.next) };
}

function leftAtTs(after: KeysetPosition | undefined): number {
  const count = Number(after?.id);
  return count > 0 ? count : 0;
}

async function* ownBatches(
  ctx: Context,
  opts: AuditPageOptions,
  from: KeysetPosition | undefined,
  first: number,
): AsyncGenerator<AuditEvent[]> {
  const { op, since } = opts;
  let position = from;
  let size = first;
  for (;;) {
    const read = auditRowsRead(size);
    const batch = await auditList(ctx, { op, since, limit: read, after: position });
    yield batch;
    const last = batch[batch.length - 1];
    if (last === undefined || batch.length < read) return;
    position = { key: last.ts, id: last.id };
    size = read * 2;
  }
}

async function ownRows(
  ctx: Context,
  opts: AuditPageOptions,
  wanted: number,
): Promise<AuditEvent[]> {
  const { after } = opts;
  const left = leftAtTs(after);
  const from =
    after === undefined
      ? undefined
      : { key: after.key, id: left === 0 ? 0 : Number.MAX_SAFE_INTEGER };
  const head: AuditEvent[] = [];
  const rest: AuditEvent[] = [];
  for await (const batch of ownBatches(ctx, opts, from, left + wanted)) {
    for (const row of batch) (rest.length === 0 && row.ts === after?.key ? head : rest).push(row);
    if (head.length > left) head.splice(0, head.length - left);
    if (rest.length > 0 && head.length + rest.length >= wanted) break;
  }
  return [...head, ...rest].slice(0, wanted);
}

async function rowsBelow(ctx: Context, opts: AuditPageOptions, last: AuditEvent): Promise<number> {
  let count = 0;
  for await (const batch of ownBatches(ctx, opts, { key: last.ts, id: last.id }, opts.limit + 1)) {
    for (const row of batch) {
      if (row.ts !== last.ts) return count;
      count += 1;
    }
  }
  return count;
}

function withoutId(row: AuditEvent): AuditPageRow {
  const { ts, tenantId, actor, op, targetId, metadata } = row;
  return { ts, tenantId, actor, op, targetId, metadata };
}

async function ownRowsPage(ctx: Context, opts: AuditPageOptions): Promise<AuditPage> {
  const kept = await ownRows(ctx, opts, opts.limit + 1);
  const shown = kept.slice(0, opts.limit);
  const last = shown[shown.length - 1];
  const items = shown.map(withoutId);
  if (last === undefined || kept.length <= opts.limit) return { items, nextCursor: null };
  return {
    items,
    nextCursor: encodeCursor({ key: last.ts, id: await rowsBelow(ctx, opts, last) }),
  };
}

/** The pass that removes audit errors; it leads the reason on each forget row. */
export type AuditPass = 'audit --fix' | 'sleep-audit';

function maintenanceOf(ctx: ContextWith<'auditMaintenance'>): AuditMaintenance {
  return ctx.store.auditMaintenance;
}

/** Delete the memories an audit marked as errors, each with its own forget row, and answer the
 * ids that went: a pinned or raw row stays. */
export async function auditRemoveErrors(
  ctx: ContextWith<'auditMaintenance'>,
  pass: AuditPass,
  issues: readonly AuditIssue[],
): Promise<string[]> {
  const removals = issues
    .filter((issue) => issue.severity === 'error')
    .map((issue) => ({ id: issue.memoryId, reason: `${pass}: ${issue.reason}` }));
  if (removals.length === 0) return [];
  return maintenanceOf(ctx).deleteAutomatically(removals, ctx.actor.subject);
}

/** The caller's memories run through the quality audit a page at a time, as each row is judged
 * alone; a memory that backs an object is never marked for removal. */
export async function auditMemoryQuality(
  ctx: ContextWith<'auditMaintenance'>,
  opts: { pageSize?: number } = {},
): Promise<AuditResult> {
  const audit: AuditResult = { total: 0, issues: [], clean: 0 };
  for await (const page of memoryPages(ctx.store, ctx.tenantId, opts.pageSize)) {
    const backing = await maintenanceOf(ctx).objectBackedAmong(page.map((e) => e.id));
    const part = auditMemories(page, backing);
    audit.total += part.total;
    audit.clean += part.clean;
    audit.issues.push(...part.issues);
  }
  return audit;
}

/** Audit repair for the caller's tenant: a preview, or with `apply` the moves of certain defects
 * to dormant storage behind a backup. */
export async function memoryQualityRepair(
  ctx: ContextWith<'auditMaintenance'>,
  apply: boolean,
): Promise<QualityRepairResult> {
  return maintenanceOf(ctx).repairQuality(ctx.tenantId, apply, PROTECTED_ROWS);
}

/** The repair sleep and the daily runner apply once per store after an upgrade; null when it
 * already ran there. */
export async function memoryQualityRepairOnce(
  ctx: ContextWith<'auditMaintenance'>,
): Promise<QualityRepairResult | null> {
  return maintenanceOf(ctx).repairQualityOnce(ctx.tenantId, PROTECTED_ROWS);
}

export interface PruneAuditOptions {
  /** Cutoff in days. Rows with `ts < (now - N days)` are deleted. */
  olderThanDays: number;
  /** When true, count matching rows but do NOT delete. Default false. */
  dryRun?: boolean;
}

export interface PruneAuditResult {
  /** ISO timestamp of the cutoff. Rows with ts strictly less than this were deleted. */
  cutoff: string;
  /** Number of audit_log rows deleted (or that would be deleted, if dryRun). */
  count: number;
  /** Echo back whether this was a dry run. */
  dryRun: boolean;
}

/** Cutoff ISO timestamp for N days ago; exported so tests can pin "now" without mocking Date. */
export function computeCutoff(days: number, now: Date): string {
  const cutoff = new Date(now.getTime() - days * DAY_MS);
  return cutoff.toISOString();
}

/** Delete the caller's tenant's audit_log rows older than `olderThanDays`, then record an
 * `audit_prune` row as `ctx.actor`; opt-in, since retention floors (HIPAA, SOX, GDPR) apply. The
 * row is written after the DELETE, so a call never prunes its own record. Throws on non-positive
 * days or an empty tenant. */
export async function auditPrune(
  ctx: ContextWith<'auditMaintenance'>,
  opts: PruneAuditOptions,
): Promise<PruneAuditResult> {
  if (!Number.isFinite(opts.olderThanDays) || opts.olderThanDays <= 0) {
    throw new Error(
      `auditPrune: olderThanDays must be a positive number, got ${opts.olderThanDays}`,
    );
  }
  if (!ctx.tenantId) {
    throw new Error('auditPrune: tenantId is required');
  }
  const dryRun = opts.dryRun === true;
  const cutoff = computeCutoff(opts.olderThanDays, ctx.infra.clock());
  const prune = {
    tenantId: ctx.tenantId,
    cutoff,
    actor: ctx.actor.subject,
    olderThanDays: opts.olderThanDays,
    dryRun,
  };
  const count = await maintenanceOf(ctx).pruneAuditRows(prune);
  return { cutoff, count, dryRun };
}
