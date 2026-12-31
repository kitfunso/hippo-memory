// Moves what hippo itself saved from one chat out of a store that other people can read.
import { NotFoundError } from '../../base/errors/api-errors.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import { isQuarantineScope, scopeReaderOf } from '../../base/scope/recall-scope.js';
import { isSessionDigestRow } from '../../base/session/session-digest-row.js';
import { READ_PAGE_ROWS, readAll } from '../../base/util/pages.js';
import { detectSecret } from '../../base/util/secret-detect.js';
import { sharedOrigin } from '../../domain/sharing/share.js';
import { removeRow } from '../../domain/trust/reject-flow.js';
import { indexWritten } from '../detached.js';
import type { Context, ContextWith } from '../types.js';
import { reportRemoval } from './removal.js';

const REASON = 'the person asked for privacy in this chat';

/** Every row that hippo saved from the chat, retired ones too. */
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

/** Writes `rows` into the person's `home` store under the project's name there. Each keeps its id,
 * so a second try after a failure adds nothing. */
export async function copyRowsHome(
  ctx: ContextWith<'folderFiles'>,
  home: Context,
  rows: readonly MemoryEntry[],
): Promise<void> {
  const project = await ctx.store.folderFiles.home();
  for (const row of rows.filter(belongsHome)) {
    const entry = { ...row, originProject: sharedOrigin(project, row) };
    await home.store.entryWrites.writeEntry({ entry, actor: ctx.actor.subject });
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
