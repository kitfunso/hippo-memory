// Pin or unpin a memory, so decay and sleep leave it alone.

import { isUnhomedUserRule, USER_RULE_TAG, type MemoryEntry } from '../../base/memory/entry.js';
import type { ProjectTagReads } from '../../base/ports/store/project-tags.js';
import type { EntryFilter } from '../../base/ports/store/reports.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import { scopeReaderOf } from '../../base/scope/recall-scope.js';
import { readAll, READ_PAGE_ROWS } from '../../base/util/pages.js';
import type { Context } from '../types.js';

/** The live pinned rules of a tenant that were saved with no project. */
export async function pinnedUnhomedRules(
  store: Pick<ProjectTagReads, 'entriesWhere'>,
  tenantId: string,
): Promise<MemoryEntry[]> {
  const filter: EntryFilter = {
    tenantId,
    source: 'capture',
    origins: [''],
    tag: USER_RULE_TAG,
    live: true,
  };
  const rows = await readAll((after: EntryCursor | undefined) =>
    store.entriesWhere(filter, { limit: READ_PAGE_ROWS, after }),
  );
  return rows.filter((row) => row.pinned && isUnhomedUserRule(row));
}

/** A row out of reach answers as not found and a reached row the caller may not change answers
 * 403, as forget does. */
export async function memoryPin(ctx: Context, id: string, pinned: boolean): Promise<MemoryEntry> {
  return ctx.store.entryWrites.setPinned({
    tenantId: ctx.tenantId,
    actor: ctx.actor.subject,
    ...scopeReaderOf(ctx.actor),
    id,
    pinned,
  });
}
