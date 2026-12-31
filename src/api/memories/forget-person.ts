// Forget a person in one store: the look, the delete, and the undo of a delete.
import { BadRequestError } from '../../base/errors/api-errors.js';
import type { PersonFound, PersonQuery, PersonRemoved } from '../../base/ports/store/person.js';
import type { Change, UndoResult } from '../../base/ports/store/undo.js';
import { without } from '../../base/records/person-name.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { requireHostAdmin, type ContextWith } from '../types.js';
import { sharedCopiesOf } from './removal.js';

const WHAT = 'Forgetting a person';

export interface PersonLook extends PersonFound {
  /** The global store's shared copies of the notes that go; they go too. */
  readonly copies: readonly string[];
  /** Copies a person promoted there: they stay unless they hold the name themselves. */
  readonly promoted: readonly string[];
}

/** Every place of this store that names the person, and the copies of its notes; changes nothing. */
export async function findPerson(
  ctx: ContextWith<'person'>,
  query: PersonQuery,
): Promise<PersonLook> {
  requireHostAdmin(ctx, WHAT);
  const found = await ctx.store.person.find(ctx.tenantId, query);
  const shared = await sharedCopiesOf(ctx, found.rows);
  const isPromoted = (copy: { source?: string }) => !!copy.source?.startsWith('promoted:');
  return {
    ...found,
    copies: shared.filter((copy) => !isPromoted(copy)).map((copy) => copy.id),
    promoted: shared.filter(isPromoted).map((copy) => copy.id),
  };
}

export interface ForgetPersonOptions {
  /** Where this store's undo file goes, before anything is committed. */
  readonly undoPath: string;
  /** Saves what a compaction left waiting, so its text is found with the rest. */
  readonly importSpool: () => Promise<number>;
}

export interface PersonForgotten extends PersonRemoved {
  /** What a second search found; null when the store was too busy to be searched again. */
  readonly left: PersonFound | null;
}

/** Deletes the person's notes from this store and takes the name out of what stays. A busy error
 * means that nothing changed here: once the delete is committed, every trouble is in the result. */
export async function forgetPerson(
  ctx: ContextWith<'person'>,
  query: PersonQuery,
  { undoPath, importSpool }: ForgetPersonOptions,
): Promise<PersonForgotten> {
  requireHostAdmin(ctx, WHAT);
  await importSpool();
  const removed = await ctx.store.person.remove(ctx.tenantId, query, undoPath, ctx.actor.subject);
  try {
    return { ...removed, left: await ctx.store.person.find(ctx.tenantId, query) };
  } catch (err) {
    const hide = without(query.names);
    log.warn(hide(`could not search again: ${errorMessage(err)}`), errorFields(err, hide));
    return { ...removed, left: null };
  }
}

/** Brings back what one undo file holds of this store. */
export async function undoForget(
  ctx: ContextWith<'person'>,
  undo: {
    readonly tenant: string;
    readonly changes: readonly Change[];
    readonly deletedAt?: string;
  },
): Promise<UndoResult> {
  requireHostAdmin(ctx, WHAT);
  if (undo.tenant !== ctx.tenantId) {
    throw new BadRequestError('This undo file is of another tenant. Nothing was changed.');
  }
  return ctx.store.person.undo(ctx.tenantId, undo.changes, ctx.actor.subject, undo.deletedAt);
}
