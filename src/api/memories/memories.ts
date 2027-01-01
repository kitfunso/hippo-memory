// Memory reads for the CLI verbs: one row by id, the tenant's rows, or with a host admin every
// tenant's.
import type { MemoryEntry } from '../../base/memory/entry.js';
import type { RequiredStore } from '../../base/ports/store.js';
import { requireHostAdmin, type Context, type ContextWith } from '../types.js';
import { ALL_TENANTS, type TenantId } from '../../base/util/tenant.js';
import type { EntryCursor } from '../../base/ports/store/types.js';

/** The row `id` in the caller's tenant, or null when it is missing or another tenant's. */
export async function memoryGet(ctx: Context, id: string): Promise<MemoryEntry | null> {
  const [entry] = await ctx.store.entriesByIds([id], ctx.tenantId);
  return entry ?? null;
}

/** Which rows a read covers: the caller's tenant, or with `everyTenant` the whole store. */
export interface TenantReach {
  everyTenant?: boolean;
}

function tenantFilter(ctx: Context, reach: TenantReach): TenantId {
  if (!reach.everyTenant) return ctx.tenantId;
  requireHostAdmin(ctx, 'Reading every tenant');
  return ALL_TENANTS;
}

/** Rows a listing reads per query by default; the verbs still receive every row. */
const LIST_PAGE_SIZE = 1000;

/** The tenant's memory rows, oldest first, `pageSize` per query, so a pass can hold one page. */
export async function* memoryPages(
  store: RequiredStore,
  tenant: TenantId,
  pageSize: number = LIST_PAGE_SIZE,
  origins?: readonly string[],
): AsyncGenerator<MemoryEntry[]> {
  const limit = Math.max(1, Math.trunc(pageSize));
  let after: EntryCursor | undefined;
  do {
    const page = await store.entriesWhere({ tenantId: tenant, origins }, { limit, after });
    yield page.entries;
    after = page.next ?? undefined;
  } while (after);
}

/** Every memory row in reach, oldest first, read `pageSize` rows per query so no single read
 * grows with the store. `origins` keeps the rows of these projects, named exactly. */
export async function memoryList(
  ctx: Context,
  reach: TenantReach = {},
  opts: { pageSize?: number; origins?: readonly string[] } = {},
): Promise<MemoryEntry[]> {
  const all: MemoryEntry[] = [];
  const tenant = tenantFilter(ctx, reach);
  for await (const page of memoryPages(ctx.store, tenant, opts.pageSize, opts.origins)) {
    all.push(...page);
  }
  return all;
}

/** How many memory rows the whole store holds, counted in SQL. */
export async function memoryCountAll(ctx: ContextWith<'reports'>): Promise<number> {
  requireHostAdmin(ctx, 'Reading every tenant');
  return ctx.store.reports.countEntries();
}

/** The rows in reach among `ids`; a missing id or one out of reach is absent. */
export async function memoryListByIds(
  ctx: Context,
  ids: readonly string[],
  reach: TenantReach = {},
): Promise<MemoryEntry[]> {
  return ctx.store.entriesByIds(ids, tenantFilter(ctx, reach));
}
