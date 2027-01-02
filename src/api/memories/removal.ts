// What a person's removal takes beside the row itself: the summaries over it, and the copies hippo
// shared to the operator's global store. Also how the reply names each.
import { NotFoundError } from '../../base/errors/api-errors.js';
import { isImport } from '../../base/memory/agent-memory-tools.js';
import { REFINED_TAG, type MemoryEntry } from '../../base/memory/entry.js';
import { isQuarantineScope, isSuperseded } from '../../base/memory/liveness.js';
import { isReplacedByDecision, SUPERSEDED_TAG } from '../../base/memory/stale-mark.js';
import type { RowRemovalWrite, StoreWith } from '../../base/ports/store.js';
import type { DormantMemory } from '../../base/ports/store/dormant.js';
import type { RemovedRows } from '../../base/ports/store/entry-writes.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import { inPersonsWords } from '../../base/records/merge-undo.js';
import { scopeReaderOf } from '../../base/scope/recall-scope.js';
import { errorClassFields, errorMessage, log } from '../../base/util/log.js';
import { READ_PAGE_ROWS, readAll } from '../../base/util/pages.js';
import { duplicateKey, heldTexts, identityText } from '../../base/util/same-text.js';
import { removeDormantRow, removeRow } from '../../domain/trust/reject-flow.js';
import { globalTargetOf } from '../infra.js';
import type { Context, ContextWith } from '../types.js';
import type { HoldingRow, PinSparing, RemovedChatCopies } from './forget-copies.js';

/** A row that went with the memory: a merged memory or a fact made from it, the row that an import
 * replaced with it, a copy that hippo saved from the chat, or one in the operator's global store. */
export interface AlsoRemoved {
  readonly id: string;
  readonly kind: 'merged' | 'fact' | 'import' | 'copy' | 'chat copy';
  /** Set when the text was a person's own edit. */
  edited?: true;
  pinned?: true;
}

/** A copy a person promoted or pinned; a `raw` one goes only with an archive. */
export interface KeptCopy {
  readonly id: string;
  raw?: true;
  /** Set when only the pin kept it. */
  pinned?: true;
}

/** Each part is set only when there is something to say. */
export interface RemovalReport {
  alsoRemoved?: readonly AlsoRemoved[];
  /** The promoted copies, and for an agent the pinned ones, a forget leaves in the global store. */
  keptCopies?: readonly KeptCopy[];
  /** Ids of a person's own edits of a merged memory that went, oldest first; they stay. */
  keptEdits?: readonly string[];
  /** How many source memories stay when a person forgets the merged memory itself. */
  keptSources?: number;
  /** Why a copy in the global store may still be there; the memory itself is gone or replaced. */
  sharedCopyError?: string;
  /** The files that can hold the removed words until that store's next sleep, and why. */
  fileCleanLater?: readonly FileCleanLater[];
  /** Rows that hippo saved from the chat and that stay, though they hold words of the memory. */
  alsoHolds?: readonly HoldingRow[];
  /** The note went, but the search for its chat copies failed. */
  chatSearchFailed?: true;
  /** Set when no chat of this store will save the words of the removed memory as a note again. */
  marked?: true;
}

export interface FileCleanLater {
  readonly store: 'project' | 'global';
  readonly reason: string;
}

/** Removes the shared copies of every row that went, then names all that went with `gone`. To promote
 * and then forget is how a person moves a memory, so only a reject takes a promoted copy. */
export async function reportRemoval(
  ctx: Context,
  gone: readonly MemoryEntry[],
  beside: readonly MemoryEntry[],
  opts: CopyRemoval,
): Promise<RemovalReport> {
  const chatCopies = opts.chat?.copies ?? [];
  const alongside = [...beside, ...(opts.chat?.alongside ?? [])];
  const all = [...gone, ...chatCopies, ...alongside];
  const { copies, kept, error } = await removeSharedCopies(ctx, all, opts);
  // A replaced row stays on record here, but its shared copies are gone all the same.
  const rowsWent = !opts.replaced && gone.length + alongside.length > 0;
  const here = ctx.reach?.isGlobal ? 'global' : 'project';
  const later = [
    ...(rowsWent ? await dropRemovedWords(here, ctx.store, opts) : []),
    ...(copies.length > 0
      ? await dropRemovedWords('global', globalTargetOf(ctx)?.store, opts)
      : []),
  ];
  const alsoRemoved = [
    ...chatCopies.map((row) => named(row, 'chat copy')),
    ...alongside.map((row) => named(row, kindOf(row))),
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
  if (later.length > 0) report.fileCleanLater = later;
  if (opts.chat?.alsoHolds.length) report.alsoHolds = opts.chat.alsoHolds;
  if (opts.chat?.searchFailed) report.chatSearchFailed = true;
  if (opts.marked && !comesBack(ctx, opts.marked)) report.marked = true;
  return report;
}

/** Whether a marked row can still come back: from the agent's memory file it was read out of, from the
 * sources that sleep merged into it, or, for a row of the global store, from a project's own chats. */
function comesBack(ctx: Context, { source }: MemoryEntry): boolean {
  return ctx.reach?.isGlobal === true || source === 'consolidation' || isImport(source);
}

/** The search indexes, the write-ahead log and gaps in the file keep a removed row's words, so a
 * removal ends with a clean of all three; when it cannot, the next sleep does it. A rule that a
 * captured line retired is no removal a person waits for, so it never writes the file anew. */
async function dropRemovedWords(
  name: FileCleanLater['store'],
  store: StoreWith<never, 'consolidation'> | undefined,
  { replaced }: CopyRemoval,
): Promise<FileCleanLater[]> {
  try {
    await store?.consolidation?.mergeSearchIndex?.({ rewriteFile: replaced ? false : 'small' });
    return [];
  } catch (err) {
    return [{ store: name, reason: errorMessage(err) }];
  }
}

/** `reportRemoval` for the rules of `project` that the captured `reversals` retired by a line such as
 * "`X` is no longer used". Words that a live rule still says are true, so their copies stay. */
export async function reportRetiredRules(
  ctx: Context,
  reversals: readonly MemoryEntry[],
  project: readonly string[],
): Promise<RemovalReport> {
  const captured = { tenantId: ctx.tenantId, source: 'capture', origins: project };
  const rows = await readAll((after: EntryCursor | undefined) =>
    ctx.store.entriesWhere(captured, { limit: READ_PAGE_ROWS, after }),
  );
  const words = (row: MemoryEntry): string => duplicateKey(identityText(row));
  const reversing = new Set<string | null>(reversals.map((rule) => rule.id));
  const retired = new Set(rows.filter((row) => reversing.has(row.supersededBy)).map(words));
  const live = new Set(rows.filter((row) => !isSuperseded(row)).map(words));
  // By words, not id: the copy can be of an older note that the retired rule had replaced.
  const gone = rows.filter((row) => retired.has(words(row)) && !live.has(words(row)));
  if (gone.length === 0) return {};
  return reportRemoval(ctx, gone, [], { promoted: 'keep', replaced: true });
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

function kindOf(row: MemoryEntry): AlsoRemoved['kind'] {
  if (row.source === 'consolidation') return 'merged';
  // A fact keeps the source of the row it was read out of.
  return row.extractedFrom === null && row.source.startsWith('import:') ? 'import' : 'fact';
}

const named = (row: MemoryEntry, kind: AlsoRemoved['kind']) => ({ row, kind });

function describe(
  row: MemoryEntry,
  kind: AlsoRemoved['kind'],
  alongside: readonly MemoryEntry[],
): AlsoRemoved {
  const edited =
    (kind === 'merged' || kind === 'fact') &&
    (inPersonsWords(row) || alongside.some((old) => old.supersededBy === row.id));
  const item: AlsoRemoved = { id: row.id, kind };
  if (edited) item.edited = true;
  if (row.pinned) item.pinned = true;
  return item;
}

const isSharedCopy = ({ source = '' }: { source?: string }): boolean =>
  /^(shared|promoted):/.test(source);

type CopyFields = Pick<DormantMemory, 'content' | 'source' | 'created'> & {
  leadIn?: string | null;
};

/** What a row and its shared copy have in common. */
type CopiedRow = Pick<MemoryEntry, 'content' | 'leadIn' | 'created' | 'source'>;

/** A copy keeps its row's text and creation stamp, so another row with the same text is none. */
function isCopyOf(copy: CopyFields, row: CopiedRow): boolean {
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

interface CopyRemoval extends PinSparing {
  readonly promoted: 'keep' | 'remove';
  /** Set when the rows stay on record, under a newer text or hidden for good. */
  readonly replaced?: boolean;
  /** As in the project's own removal: what a person pinned or reworded stays. */
  readonly unasked?: boolean;
  /** The removed row whose words the store marked. */
  readonly marked?: MemoryEntry;
  readonly chat?: RemovedChatCopies;
}

/** The global store a project's removal reaches; none from the global store itself. */
function globalBeside(ctx: Context) {
  // `global` is set only where a store is there to read, so this makes none.
  const here = ctx.reach?.global !== undefined && !ctx.reach.isGlobal;
  return here ? globalTargetOf(ctx)?.store : undefined;
}

type SharedCopy = MemoryEntry | DormantMemory;

/** The global store's copies of `rows`, live and faded, and of `made`, the rows hippo made from
 * replaced ones; reads only. */
export async function sharedCopiesOf(
  ctx: Context,
  rows: readonly CopiedRow[],
  made: readonly CopiedRow[] = [],
): Promise<SharedCopy[]> {
  // A row that came down from the global store is a copy itself, and no source of one there.
  const sources = [...rows.filter((row) => !isSharedCopy(row)), ...made];
  const store = globalBeside(ctx);
  if (store === undefined || sources.length === 0) return [];
  const texts = sources.map(identityText);
  const held = await store.captures.textsHolding(ctx.tenantId, texts, { everyScope: true });
  const ids = held.flatMap((row) => row.id ?? []);
  const live = await store.entriesByIds(ids, ctx.tenantId);
  const found = [...live, ...(await fadedCopies(ctx, store))];
  return found.filter((one) => sources.some((row) => isCopyOf(one, row)));
}

/** The two stores share no transaction, so a failure here is told and undoes nothing. */
export async function removeSharedCopies(
  ctx: Context,
  gone: readonly MemoryEntry[],
  { promoted, replaced, unasked, sparePinned }: CopyRemoval,
): Promise<RemovedCopies> {
  const sources = gone.filter((row) => !isSharedCopy(row));
  const store = globalBeside(ctx);
  const done: RemovedCopies = { copies: [], kept: [] };
  if (store === undefined || sources.length === 0) return done;
  const failed: string[] = [];
  try {
    const made = replaced ? await madeFrom(ctx, sources) : [];
    for (const copy of await sharedCopiesOf(ctx, gone, made)) {
      const faded = 'dormantAt' in copy;
      const isPromoted = promoted === 'keep' && copy.source?.startsWith('promoted:');
      if (isPromoted || (sparePinned && !faded && copy.pinned)) {
        const kept: KeptCopy = { id: copy.id };
        if (!faded && copy.kind === 'raw') kept.raw = true;
        if (!isPromoted) kept.pinned = true;
        done.kept.push(kept);
        continue;
      }
      try {
        const gone = faded
          ? await removeDormantRow(store, { ...byOf(ctx), ownScope: null }, copy)
          : await removeLiveCopy(store, copy, copyRemoval(ctx, copy, unasked));
        const rows = [...(gone?.whole ?? []), ...(gone?.alongside ?? [])];
        done.copies.push(...rows.map((row) => named(row, 'copy')));
      } catch (err) {
        // Another command removed it first.
        if (err instanceof NotFoundError) continue;
        const error = errorMessage(err);
        log.warn(`could not remove shared copy ${copy.id}`, { error, ...errorClassFields(err) });
        failed.push(`${copy.id}: ${error}`);
      }
    }
  } catch (err) {
    const error = errorMessage(err);
    log.warn('could not look for shared copies', { error, ...errorClassFields(err) });
    failed.push(error);
  }
  return failed.length > 0 ? { ...done, error: failed.join('; ') } : done;
}

/** The project's merged memories that quote a replaced text or that a model wrote from it, which wait
 * for the next sleep, and the facts read out of it, now stale; a shared copy of any must not wait. */
async function madeFrom(
  ctx: ContextWith<never, 'captures'>,
  replaced: readonly MemoryEntry[],
): Promise<MemoryEntry[]> {
  const texts = replaced.map((row) => row.content);
  const everyScope = { everyScope: true } as const;
  const held = await ctx.store.captures?.textsHolding(ctx.tenantId, texts, everyScope);
  const ids = (held ?? []).flatMap((row) => row.id ?? []);
  const rows = await ctx.store.entriesByIds(ids, ctx.tenantId);
  const keys = new Set(texts.map(duplicateKey));
  const merged = rows.filter((row) => heldTexts(row).some((text) => keys.has(duplicateKey(text))));
  const gone = new Set<string | null>(replaced.map((row) => row.id));
  const tagged = (tag: string) =>
    readAll((after: EntryCursor | undefined) =>
      ctx.store.entriesWhere({ tenantId: ctx.tenantId, tag }, { limit: READ_PAGE_ROWS, after }),
    );
  const stale = await tagged(SUPERSEDED_TAG);
  const refined = await tagged(REFINED_TAG);
  return [
    ...merged,
    ...refined.filter((row) => !inPersonsWords(row) && row.parents.some((id) => gone.has(id))),
    ...stale.filter((row) => isReplacedByDecision(row) && gone.has(row.extractedFrom)),
  ];
}

type GlobalStore = StoreWith<never, 'dormant'>;

const byOf = (ctx: Context) => ({ tenantId: ctx.tenantId, actor: ctx.actor.subject });

/** The shared copies that faded in the global store; none on a store that keeps no faded rows. */
async function fadedCopies(ctx: Context, { dormant }: GlobalStore): Promise<DormantMemory[]> {
  const all = { limit: Number.MAX_SAFE_INTEGER };
  const faded = (await dormant?.list(ctx.tenantId, null, all)) ?? [];
  return faded.filter(isSharedCopy);
}

async function removeLiveCopy(
  store: GlobalStore,
  copy: MemoryEntry,
  removal: RowRemovalWrite,
): Promise<RemovedRows> {
  const { alongside } = await removeRow(store, removal, copy.dagParentId);
  return { whole: [copy], alongside };
}

function copyRemoval(ctx: Context, copy: MemoryEntry, unasked?: boolean): RowRemovalWrite {
  const rights = scopeReaderOf(ctx.actor);
  // An unasked removal is the project's own, so it needs no right of the person who set it off.
  const role = unasked ? 'admin' : rights.role;
  const removal = { ...byOf(ctx), ...rights, role, id: copy.id, unasked } as const;
  return copy.kind === 'raw' ? { ...removal, reason: 'its source was removed' } : removal;
}
