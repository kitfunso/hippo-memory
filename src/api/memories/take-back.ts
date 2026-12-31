// Moves what was saved from one chat out of a store that other people can read.
import { NotFoundError } from '../../base/errors/api-errors.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import { isQuarantineScope, scopeReaderOf } from '../../base/scope/recall-scope.js';
import { isSessionDigestRow } from '../../base/session/session-digest-row.js';
import { READ_PAGE_ROWS, readAll } from '../../base/util/pages.js';
import { detectSecret } from '../../base/util/secret-detect.js';
import { removeRow } from '../../domain/trust/reject-flow.js';
import { indexWritten } from '../detached.js';
import type { Context, ContextWith } from '../types.js';
import { reportRemoval } from './removal.js';

const REASON = 'the person asked for privacy in this chat';

/** Every row that was saved from the chat, retired ones too. */
export function chatRows(ctx: Context, sessionId: string): Promise<MemoryEntry[]> {
  const filter = { tenantId: ctx.tenantId, sessionId };
  return readAll((after: EntryCursor | undefined) =>
    ctx.store.entriesWhere(filter, { limit: READ_PAGE_ROWS, after }),
  );
}

/** Whether the home store may hold the row. Typed messages and digests stay out of it, as at any
 * save, and a held row would lose its review. */
function belongsHome(row: MemoryEntry): boolean {
  if (row.kind === 'raw' || isSessionDigestRow(row) || isQuarantineScope(row.scope)) return false;
  return !detectSecret(row).flagged;
}

/** Whether the row may leave the project's store. A verified one was saved by hand, so it goes only
 * when the home store takes a copy; `home` says whether there is one. */
export function mayGo(row: MemoryEntry, home: boolean): boolean {
  return row.confidence !== 'verified' || (home && belongsHome(row));
}

/** Writes `rows` of one chat into the person's `home` store as notes of `project`, the name of the
 * chat's folder there. Each keeps its id, so a second try after a failure adds nothing. */
export async function copyRowsHome(
  home: ContextWith<never, 'rejections'>,
  project: string,
  rows: readonly MemoryEntry[],
): Promise<void> {
  // A shared store can hold a row with no project name, and the home store gives such a row to nobody.
  const entries = rows.filter(belongsHome).map((row) => ({ ...row, originProject: project }));
  const checks = entries.map((row) => ({
    row,
    projectNames: [project],
    saidAt: row.validFrom || row.created,
  }));
  // The person can have deleted the words, or somebody named in them, at home in the meantime.
  const deleted = (await home.store.rejections?.forgottenAmong?.(home.tenantId, checks)) ?? [];
  for (const entry of entries.filter((row, i) => row.confidence === 'verified' || !deleted[i])) {
    await home.store.entryWrites.writeEntry({ entry, actor: home.actor.subject });
    await indexWritten(home, entry);
  }
}

/** Removes `rows` and gives all that went. A row that cannot go throws, so the caller saves nothing
 * as if all were well. */
export async function takeBackRows(
  ctx: Context,
  rows: readonly MemoryEntry[],
): Promise<readonly MemoryEntry[]> {
  const by = { tenantId: ctx.tenantId, actor: ctx.actor.subject, ...scopeReaderOf(ctx.actor) };
  const alongside: MemoryEntry[] = [];
  for (const row of rows) {
    try {
      const removal = { ...by, id: row.id, ...(row.kind === 'raw' && { reason: REASON }) };
      alongside.push(...(await removeRow(ctx.store, removal, row.dagParentId)).alongside);
    } catch (err) {
      // It went with a row before it, or another command took it.
      if (!(err instanceof NotFoundError)) throw err;
    }
  }
  await reportRemoval(ctx, rows, alongside, { promoted: 'remove' });
  return [...rows, ...alongside];
}
