// Copying memories between a folder's store and the operator's global store: share one or the best
// by transfer score, list the projects that shared, and sync the global rows down. The caller's
// tenant scopes each read of its own store.

import type { MemoryEntry } from '../base/memory/entry.js';
import type { MemoryId } from '../base/memory/memory-id.js';
import { BadRequestError } from '../base/errors/api-errors.js';
import { ALL_TENANTS } from '../base/util/tenant.js';
import { syncGlobalToLocal } from '../domain/sharing/global-sync.js';
import { autoShare, listPeers, shareMemory, type ShareOutcome } from '../domain/sharing/share.js';
import { globalTargetOf } from './infra.js';
import { withDetached } from './detached.js';
import { requireHostAdmin, sharedStoreOf, type Context, type ContextWith } from './types.js';

export { AUTO_SHARE_MIN_SCORE, transferScore } from '../domain/sharing/share.js';

/** One project's rows in the global store. */
export interface SharePeer {
  readonly project: string;
  readonly count: number;
  readonly latest: string;
}

function requireGlobalTarget(
  ctx: Context,
  action: string,
): NonNullable<ReturnType<typeof globalTargetOf>> {
  if (sharedStoreOf(ctx)) {
    throw new BadRequestError(
      `${action} is off on a shared store: it serves many people and keeps no operator global store, ` +
        'so nothing is copied to or from one.',
    );
  }
  const target = globalTargetOf(ctx);
  if (target === undefined) {
    throw new Error(`${action} needs ctx.reach.globalTarget, the global store`);
  }
  return target;
}

/** Copies one of the caller's memories to the global store unless its transfer score is too low
 * and `force` is off, or the caller's global rows already hold its text. */
export async function shareToGlobal(
  ctx: ContextWith<'folderFiles'>,
  id: MemoryId,
  opts: { readonly force: boolean },
): Promise<ShareOutcome> {
  const target = requireGlobalTarget(ctx, 'share');
  const options = {
    force: opts.force,
    tenantId: ctx.tenantId,
    embed: ctx.infra,
    actor: ctx.actor,
  };
  return withDetached(ctx, (detached) => shareMemory(ctx, target, id, { ...options, detached }));
}

/** The caller's memories whose transfer score reaches `minScore`, copied to the global store
 * unless `dryRun`. */
export async function autoShareToGlobal(
  ctx: ContextWith<'sharing' | 'folderFiles'>,
  opts: { readonly minScore: number; readonly dryRun: boolean },
): Promise<MemoryEntry[]> {
  const target = requireGlobalTarget(ctx, 'auto-share');
  const options = { ...opts, tenantId: ctx.tenantId, embed: ctx.infra };
  return withDetached(ctx, (detached) => autoShare(ctx, target, { ...options, detached }));
}

/** The projects that shared into the global store: the caller's tenant, or every tenant for the
 * host's operator. */
export async function sharePeers(
  ctx: Context,
  opts: { readonly allTenants?: boolean } = {},
): Promise<SharePeer[]> {
  if (opts.allTenants === true) requireHostAdmin(ctx, "Listing every tenant's peers");
  return listPeers(
    requireGlobalTarget(ctx, 'peers'),
    opts.allTenants === true ? ALL_TENANTS : ctx.tenantId,
  );
}

/** Copies the global rows the caller's store lacks into it; other projects' rows only with
 * `includeCrossProject`, and with `intoShared`, a store that others read, only what somebody shared. */
export async function syncFromGlobal(
  ctx: ContextWith<'sharing' | 'folderFiles' | 'lessonWrites' | 'rejections'>,
  opts: { readonly includeCrossProject: boolean; readonly intoShared?: boolean },
): Promise<number> {
  const local = { store: ctx.store, config: ctx.config, embedderFor: ctx.infra.embedderFor };
  const target = requireGlobalTarget(ctx, 'sync');
  const options = { ...opts, tenantId: ctx.tenantId, embed: ctx.infra };
  return withDetached(ctx, (detached) =>
    syncGlobalToLocal(local, target, { ...options, detached }),
  );
}
