// What a person's removal takes beside the row itself: the summaries over it, and the copies hippo
// shared to the operator's global store. Also how the reply names each.
import { NotFoundError } from '../../base/errors/api-errors.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { isQuarantineScope, isSuperseded } from '../../base/memory/liveness.js';
import type { RowRemovalWrite } from '../../base/ports/store.js';
import { inPersonsWords } from '../../base/records/merge-undo.js';
import { scopeReaderOf } from '../../base/scope/recall-scope.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { identityText } from '../../base/util/same-text.js';
import { removeRow } from '../../domain/trust/reject-flow.js';
import { globalTargetOf } from '../infra.js';
import type { Context } from '../types.js';

/** A row that went with the memory: a merged memory or a fact made from it, or a copy in the
 * operator's global store. */
export interface AlsoRemoved {
  readonly id: string;
  readonly kind: 'merged' | 'fact' | 'copy';
  /** Set when the text was a person's own edit. */
  edited?: true;
  pinned?: true;
}

/** A copy a person promoted; a `raw` one goes only with an archive. */
export interface KeptCopy {
  readonly id: string;
  raw?: true;
}

/** Each part is set only when there is something to say. */
export interface RemovalReport {
  alsoRemoved?: readonly AlsoRemoved[];
  /** The promoted copies a forget leaves in the global store. */
  keptCopies?: readonly KeptCopy[];
  /** Ids of a person's own edits of a merged memory that went, oldest first; they stay. */
  keptEdits?: readonly string[];
  /** How many source memories stay when a person forgets the merged memory itself. */
  keptSources?: number;
  /** Why a copy in the global store may still be there; the memory itself is gone or replaced. */
  sharedCopyError?: string;
}

/** Removes the shared copies of every row that went, then names all that went with `gone`. To promote
 * and then forget is how a person moves a memory, so only a reject takes a promoted copy. Set
 * `replaced` when `gone` stays on record under a newer text. */
export async function reportRemoval(
  ctx: Context,
  gone: readonly MemoryEntry[],
  alongside: readonly MemoryEntry[],
  opts: { readonly promoted: 'keep' | 'remove'; readonly replaced?: boolean },
): Promise<RemovalReport> {
  const { copies, kept, error } = await removeSharedCopies(ctx, [...gone, ...alongside], opts);
  const alsoRemoved = [
    ...alongside.map((row) => named(row, row.source === 'consolidation' ? 'merged' : 'fact')),
    ...copies,
  ].map(({ row, kind }) => describe(row, kind, alongside));
  const report: RemovalReport = {};
  if (alsoRemoved.length > 0) report.alsoRemoved = alsoRemoved;
  if (kept.length > 0) report.keptCopies = kept;
  const keptEdits = await editsOfMerged(ctx, alongside);
  if (keptEdits.length > 0) report.keptEdits = keptEdits;
  const keptSources =
    opts.promoted === 'keep' && !opts.replaced ? await sourcesOfMerged(ctx, gone) : 0;
  if (keptSources > 0) report.keptSources = keptSources;
  if (error !== undefined) report.sharedCopyError = error;
  return report;
}

/** Counts the live memories the merged ones of `gone` were made from. */
async function sourcesOfMerged(ctx: Context, gone: readonly MemoryEntry[]): Promise<number> {
  const ids = gone.flatMap((row) => (row.source === 'consolidation' ? row.parents : []));
  if (ids.length === 0) return 0;
  const rows = await ctx.store.entriesByIds([...new Set(ids)], ctx.tenantId);
  return rows.filter((row) => !isSuperseded(row) && !isQuarantineScope(row.scope)).length;
}

/** The rows `hippo supersede` wrote over a merged memory that went. */
async function editsOfMerged(ctx: Context, alongside: readonly MemoryEntry[]): Promise<string[]> {
  const seen = new Set(alongside.map((row) => row.id));
  const edits: string[] = [];
  let next = alongside.filter((row) => row.source === 'consolidation');
  while (next.length > 0) {
    const ids = next.flatMap((row) => row.supersededBy || []).filter((id) => !seen.has(id));
    if (ids.length === 0) break;
    for (const id of ids) seen.add(id);
    const rows = await ctx.store.entriesByIds(ids, ctx.tenantId);
    next = rows.filter((row) => row.source === 'consolidation' && row.confidence === 'verified');
    edits.push(...next.map((row) => row.id));
  }
  return edits;
}

const named = (row: MemoryEntry, kind: AlsoRemoved['kind']) => ({ row, kind });

function describe(
  row: MemoryEntry,
  kind: AlsoRemoved['kind'],
  alongside: readonly MemoryEntry[],
): AlsoRemoved {
  const edited =
    kind !== 'copy' &&
    (inPersonsWords(row) || alongside.some((old) => old.supersededBy === row.id));
  const item: AlsoRemoved = { id: row.id, kind };
  if (edited) item.edited = true;
  if (row.pinned) item.pinned = true;
  return item;
}

const isSharedCopy = (row: MemoryEntry): boolean => /^(shared|promoted):/.test(row.source);

/** A copy keeps its row's text and creation stamp, so another row with the same text is none. */
function isCopyOf(copy: MemoryEntry, row: MemoryEntry): boolean {
  return (
    isSharedCopy(copy) &&
    copy.created === row.created &&
    copy.content === row.content &&
    (copy.leadIn ?? null) === (row.leadIn ?? null)
  );
}

interface RemovedCopies {
  readonly copies: ReturnType<typeof named>[];
  readonly kept: KeptCopy[];
  readonly error?: string;
}

/** The two stores share no transaction, so a failure here is told and undoes nothing. */
async function removeSharedCopies(
  ctx: Context,
  gone: readonly MemoryEntry[],
  { promoted }: { readonly promoted: 'keep' | 'remove' },
): Promise<RemovedCopies> {
  // A row that came down from the global store is a copy itself, and no source of one there.
  const sources = gone.filter((row) => !isSharedCopy(row));
  const store = globalTargetOf(ctx)?.store;
  const done: RemovedCopies = { copies: [], kept: [] };
  // `global` is set only where a store is there to read, so this makes none.
  const here = ctx.reach?.global !== undefined && !ctx.reach.isGlobal;
  if (store === undefined || !here || sources.length === 0) {
    return done;
  }
  const failed: string[] = [];
  try {
    const texts = sources.map(identityText);
    const held = await store.captures.textsHolding(ctx.tenantId, texts, { everyScope: true });
    const ids = held.flatMap((row) => row.id ?? []);
    const found = await store.entriesByIds(ids, ctx.tenantId);
    for (const copy of found.filter((one) => sources.some((row) => isCopyOf(one, row)))) {
      if (promoted === 'keep' && copy.source.startsWith('promoted:')) {
        done.kept.push(copy.kind === 'raw' ? { id: copy.id, raw: true } : { id: copy.id });
        continue;
      }
      try {
        const { alongside } = await removeRow(store, copyRemoval(ctx, copy), copy.dagParentId);
        done.copies.push(named(copy, 'copy'), ...alongside.map((row) => named(row, 'copy')));
      } catch (err) {
        // Another command removed it first.
        if (err instanceof NotFoundError) continue;
        log.warn(`could not remove shared copy ${copy.id}`, errorFields(err));
        failed.push(`${copy.id}: ${errorMessage(err)}`);
      }
    }
  } catch (err) {
    log.warn('could not look for shared copies', errorFields(err));
    failed.push(errorMessage(err));
  }
  return failed.length > 0 ? { ...done, error: failed.join('; ') } : done;
}

function copyRemoval(ctx: Context, copy: MemoryEntry): RowRemovalWrite {
  const by = { tenantId: ctx.tenantId, actor: ctx.actor.subject, ...scopeReaderOf(ctx.actor) };
  const removal = { ...by, id: copy.id };
  return copy.kind === 'raw' ? { ...removal, reason: 'its source was removed' } : removal;
}
