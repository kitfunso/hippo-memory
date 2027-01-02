// The copies of a deleted note that hippo itself saved from the chat, and the rows that hold its words
// and stay.
import { NotFoundError } from '../../base/errors/api-errors.js';
import {
  COMPACTION_SOURCE_PREFIX,
  USER_MESSAGE_TAG,
  type MemoryEntry,
} from '../../base/memory/entry.js';
import type { StoreHome } from '../../base/ports/store/folder-files.js';
import type { EntryNarrowing } from '../../base/ports/store/reports.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import { copyTest, holdsForm, placeOf, wrongForms } from '../../base/records/forgotten-value.js';
import { homeProjectNames } from '../../base/scope/project-identity.js';
import { readerMayChange, readerReaches, scopeReaderOf } from '../../base/scope/recall-scope.js';
import { SESSION_DIGEST_TAG } from '../../base/session/session-digest-row.js';
import { errorClassFields, errorMessage, log } from '../../base/util/log.js';
import { READ_PAGE_ROWS, readPages } from '../../base/util/pages.js';
import { removeRow } from '../../domain/trust/reject-flow.js';
import type { Context, ContextWith } from '../types.js';

/** A row that stays although it holds words of the removed note; a `raw` one goes only with an
 * archive. */
export interface HoldingRow {
  readonly id: string;
  readonly raw: boolean;
  readonly readOnly?: true;
}

/** What hippo saved by itself from a chat and what a delete of the note does with it. */
export interface ChatCopies {
  /** They say the note and no more, so they go with it. */
  readonly copies: readonly MemoryEntry[];
  readonly alsoHolds: readonly HoldingRow[];
}

/** `copies` are the ones that went. */
export interface RemovedChatCopies extends ChatCopies {
  readonly alongside: readonly MemoryEntry[];
  readonly searchFailed?: true;
}

const FROM_CHAT: readonly EntryNarrowing[] = [
  { source: 'capture' },
  { sourcePrefix: COMPACTION_SOURCE_PREFIX },
  { source: USER_MESSAGE_TAG },
  { source: SESSION_DIGEST_TAG },
];
const COPY_REASON = 'a note with the same words was deleted';

/** A store with no folder has no other names for the project. */
type FolderContext = ContextWith<never, 'folderFiles'>;

const holding = ({ id, kind }: MemoryEntry): HoldingRow => ({ id, raw: kind === 'raw' });

/** Names only readable rows in this place. Only observed chat saves may go with the note. An undo
 * gives the note it `restored`: rows from before `note`, and rows that say the old text, are right. */
export async function chatCopiesOf(
  ctx: FolderContext,
  note: MemoryEntry,
  started = ctx.infra.clock().getTime(),
  restored?: MemoryEntry,
): Promise<ChatCopies> {
  const place = placeOf(note);
  const home = await ctx.store.folderFiles?.home();
  // A shared store's chat names only its typed rules, so the search reads every project.
  const shared = home?.shared === true;
  const names = place.project === '' ? undefined : namesOf(home, place.project);
  const reader = scopeReaderOf(ctx.actor);
  const forms = wrongForms(note, restored);
  const isCopy = copyTest(note);
  const isOldText = restored && copyTest(restored);
  const copies: MemoryEntry[] = [];
  const alsoHolds: HoldingRow[] = [];
  for (const from of FROM_CHAT) {
    const filter = { tenantId: ctx.tenantId, ...from, origins: shared ? undefined : names };
    const pages = readPages((after: EntryCursor | undefined) =>
      ctx.store.entriesWhere(filter, { limit: READ_PAGE_ROWS, after }),
    );
    for await (const page of pages) {
      for (const row of page) {
        const at = Date.parse(row.created);
        if (at > started) continue;
        if (isOldText && (at <= Date.parse(note.created) || isOldText(row))) continue;
        const { scope, project } = placeOf(row);
        const own = project === '' || names?.includes(project) === true;
        const inProject = shared
          ? own || names === undefined
          : names !== undefined || project === '';
        const isHere = scope === place.scope && inProject;
        if (row.id === note.id || !isHere || !readerReaches(reader, row.scope)) continue;
        const writable = readerMayChange(reader, row);
        const copy = isCopy(row);
        if (copy && writable && (own || !shared)) copies.push(row);
        else if (copy || holdsForm(row, forms)) {
          alsoHolds.push(writable ? holding(row) : { ...holding(row), readOnly: true });
        }
      }
    }
  }
  return { copies, alsoHolds };
}

/** Every name of the note's project: all of the store's own when it is that one. */
function namesOf(home: StoreHome | undefined, project: string): readonly string[] {
  const names = home === undefined ? [] : homeProjectNames(home);
  return names.includes(project) ? names : [project];
}

/** Removes the copies, each in its own transaction, after the note itself is gone. So a failure here
 * is told and undoes nothing: a copy that could not go is named with the rows that stay. */
export async function removeChatCopies(
  ctx: Context,
  note: MemoryEntry | undefined,
  started: number,
  restored?: MemoryEntry,
): Promise<RemovedChatCopies> {
  const copies: MemoryEntry[] = [];
  const alongside: MemoryEntry[] = [];
  const stays: HoldingRow[] = [];
  if (note === undefined) return { copies, alongside, alsoHolds: stays };
  const by = { tenantId: ctx.tenantId, actor: ctx.actor.subject, ...scopeReaderOf(ctx.actor) };
  try {
    const found = await chatCopiesOf(ctx, note, started, restored);
    for (const copy of found.copies) {
      const removal = { ...by, id: copy.id, ...(copy.kind === 'raw' && { reason: COPY_REASON }) };
      try {
        const done = await removeRow(ctx.store, removal, copy.dagParentId);
        copies.push(copy);
        alongside.push(...done.alongside);
      } catch (err) {
        // Another command removed it first.
        if (err instanceof NotFoundError) continue;
        const error = errorMessage(err);
        log.warn(`could not remove chat copy ${copy.id}`, { error, ...errorClassFields(err) });
        stays.push(holding(copy));
      }
    }
    stays.push(...found.alsoHolds);
  } catch (err) {
    log.warn('could not look for chat copies', {
      error: errorMessage(err),
      ...errorClassFields(err),
    });
    return { copies, alongside, alsoHolds: stays, searchFailed: true };
  }
  return { copies, alongside, alsoHolds: stays };
}
