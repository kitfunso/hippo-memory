// Takes what hippo itself saved from one chat out of a store that other people can read.
import { NotFoundError } from '../../base/errors/api-errors.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import { scopeReaderOf } from '../../base/scope/recall-scope.js';
import { READ_PAGE_ROWS, readAll } from '../../base/util/pages.js';
import { removeRow } from '../../domain/trust/reject-flow.js';
import type { Context } from '../types.js';
import { reportRemoval } from './removal.js';

const REASON = 'the person asked for privacy in this chat';

/** Every row that hippo saved from the chat, retired ones too. */
export function chatRows(ctx: Context, sessionId: string): Promise<MemoryEntry[]> {
  const filter = { tenantId: ctx.tenantId, sessionId };
  return readAll((after: EntryCursor | undefined) =>
    ctx.store.entriesWhere(filter, { limit: READ_PAGE_ROWS, after }),
  );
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
