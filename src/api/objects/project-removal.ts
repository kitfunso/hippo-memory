import { errorMessage } from '../../base/util/log.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import type {
  Removal,
  StayingNotes,
  UndoRemovalAsk,
} from '../../base/ports/store/project-removal.js';
import type { ProjectTags, ProjectTagScope } from '../../base/ports/store/project-tags.js';
import type { GlobalTargetGroup } from '../../base/ports/store/reach.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import type { StoreWith } from '../../base/ports/store.js';
import { scopeReaderOf } from '../../base/scope/recall-scope.js';
import { READ_PAGE_ROWS, readAll } from '../../base/util/pages.js';
import { StoreNotPortedError } from '../../base/util/store-blocked.js';
import { globalTargetOf } from '../infra.js';
import { sharedOrigin } from '../../domain/sharing/share.js';
import {
  dropRemovedWords,
  fadedCopies,
  type FileCleanLater,
  isCopyOf,
  isSharedCopy,
} from '../memories/removal.js';
import type { ContextWith } from '../types.js';

type RemovalContext = ContextWith<'projectTags', 'folderFiles' | 'rejections'>;

export type ProjectNotesOptions = { readonly project: string } & (
  | { readonly dryRun: true }
  /** `nextUndoPath` names the undo file of the next store of this run. */
  | { readonly dryRun: false; readonly nextUndoPath: () => string }
);

/** The copies in the global store: how many go, how many stay and why. */
export interface CopiesRemoval {
  readonly notes: number;
  /** The project's name there: a folder's own id, when only a folder names the project. */
  readonly name: string;
  /** The project's other notes there, whatever wrote them: recall here reads them too. */
  readonly left: number;
  /** Copies of the same texts that stay, because another project's name is on them. */
  readonly others: number;
  readonly stays: StayingNotes;
}

type Takes = Extract<Removal, { state: 'takes' }>;

/** What went or would go, in counts only. */
export type ProjectNotesRemoval = { readonly project: string } &
  /** `inGlobal` counts the live notes of this project in the global store, under `globalName` there. */
  (
    | { readonly state: 'none'; readonly inGlobal: number; readonly globalName: string }
    | { readonly state: 'stays'; readonly stays: StayingNotes }
    | (Omit<Takes, 'store' | 'rows' | 'left'> & {
        readonly notes: number;
        /** Rows of the global store that a project's own store shared: its next sleep can do so again. */
        readonly shared: number;
        readonly copies: CopiesRemoval;
        /** Why the notes are out of this store and their copies are still in the global one. */
        readonly copiesFailed?: string;
        readonly fileCleanLater: readonly FileCleanLater[];
      })
  );

const NO_COPIES = {
  notes: 0,
  left: 0,
  others: 0,
  stays: { record: 0, reader: 0 },
};

function assertProjectName(project: string): void {
  // '' is the name of the notes that belong to every project.
  if (project.trim() === '') {
    throw new Error('a project name is required; user-global and unknown rows are no project');
  }
}

const scopeOf = (ctx: RemovalContext): ProjectTagScope => ({
  tenantId: ctx.tenantId,
  actor: ctx.actor.subject,
});

/** The global store, which its owner can have built before the group had these methods. */
type GlobalStore = StoreWith<GlobalTargetGroup, 'projectTags'>;
type Removals = Required<Pick<ProjectTags, 'originTallies' | 'removeNotes' | 'undoRemoval'>>;

/** The removal methods, which a store written before them leaves out. */
function removalsOf({ kind, projectTags }: Pick<GlobalStore, 'kind' | 'projectTags'>): Removals {
  if (projectTags?.removeNotes && projectTags.undoRemoval) {
    const { originTallies, removeNotes, undoRemoval } = projectTags;
    return { originTallies, removeNotes, undoRemoval };
  }
  throw new StoreNotPortedError(kind, 'projectTags.removeNotes');
}

/** The global store, where this one is a project's and the global one is there. */
function globalStoreOf(ctx: RemovalContext): GlobalStore | undefined {
  const there = ctx.reach?.global !== undefined && !ctx.reach.isGlobal;
  return there ? globalTargetOf(ctx)?.store : undefined;
}

const isAutoShared = ({ source }: { source?: string }): boolean =>
  source?.startsWith('shared:') === true;

/** The project in `shared:<project>:<time>`, for a faded copy, which has no project field. */
const sourceProject = (source = ''): string =>
  source.slice('shared:'.length).replace(/:\d{4}-\d\d-\d\dT[\d:.]+Z$/, '');

/** The copies of `rows` that hippo shared to the global store, live and faded: the ids of the
 * project's own, and a count of the others. */
async function copiesOf(
  ctx: RemovalContext,
  store: GlobalStore,
  { rows, names }: { readonly rows: readonly MemoryEntry[]; readonly names: readonly string[] },
) {
  const byCreated = new Map<string, MemoryEntry[]>();
  // A row that came down from the global store is a copy itself, and no source of one there.
  for (const row of rows.filter((one) => !isSharedCopy(one))) {
    byCreated.set(row.created, [...(byCreated.get(row.created) ?? []), row]);
  }
  const { tenantId } = ctx;
  const live = await readAll((after: EntryCursor | undefined) =>
    store.entriesWhere({ tenantId, sourcePrefix: 'shared:' }, { limit: READ_PAGE_ROWS, after }),
  );
  const copies = [...live, ...(await fadedCopies(ctx, store))]
    .filter(isAutoShared)
    .filter((copy) => byCreated.get(copy.created ?? '')?.some((row) => isCopyOf(copy, row)));
  // A note that came here by export and import has the text and the stamp of the first project's note.
  const own = copies.filter((copy) => {
    const origin = 'originProject' in copy ? copy.originProject : sourceProject(copy.source);
    return !origin || names.includes(origin);
  });
  return { ids: own.map((copy) => copy.id), others: copies.length - own.length };
}

/** How many live rows a store holds under a project name. */
async function liveNotes(ctx: RemovalContext, store: GlobalStore, project: string) {
  const tallies = await removalsOf(store).originTallies(ctx.tenantId, 'shared:');
  return tallies.find((tally) => tally.origin === project)?.live ?? 0;
}

interface Copies {
  readonly removal: CopiesRemoval;
  /** What the step did to other records of the global store. */
  readonly emptied: number;
  readonly unlinked: number;
}

/** Takes out, or looks at, the copies in the global store of the rows that go here. */
async function removeCopies(
  ctx: RemovalContext,
  opts: ProjectNotesOptions,
  { rows, store: of, name }: Takes & { readonly name: string },
): Promise<Copies> {
  const { project } = opts;
  const global = globalStoreOf(ctx);
  const nothing = { emptied: 0, unlinked: 0 };
  if (global === undefined) return { ...nothing, removal: { ...NO_COPIES, name } };
  const live = await liveNotes(ctx, global, name);
  const { ids, others } = await copiesOf(ctx, global, { rows, names: [name, project] });
  const none = { ...NO_COPIES, name, left: live, others };
  if (ids.length === 0) return { ...nothing, removal: none };
  const base = { project, reader: scopeReaderOf(ctx.actor), copies: { of, ids, name } };
  const ask = opts.dryRun
    ? { ...base, dryRun: true as const }
    : { ...base, dryRun: false as const, undoPath: opts.nextUndoPath() };
  const done = await removalsOf(global).removeNotes(scopeOf(ctx), ask);
  if (done.state === 'none') return { ...nothing, removal: none };
  const removal = { ...none, stays: done.stays };
  if (done.state === 'stays') return { ...nothing, removal };
  return {
    removal: { ...removal, notes: done.rows.length, left: done.left },
    emptied: done.emptied,
    unlinked: done.unlinked,
  };
}

/** The project's name in the global store: a folder's own id, when only a folder names it. */
export async function globalName(ctx: RemovalContext, project: string): Promise<string> {
  const home = await ctx.store.folderFiles?.home();
  return (home && sharedOrigin(home, { originProject: project })) ?? project;
}

/** As `removeCopies`; after a real removal a failure is part of the answer, for the notes are out. */
async function copiesStep(
  ctx: RemovalContext,
  opts: ProjectNotesOptions,
  takes: Takes & { readonly name: string },
): Promise<Copies & { readonly copiesFailed?: string }> {
  try {
    return await removeCopies(ctx, opts, takes);
  } catch (error) {
    if (opts.dryRun) throw error;
    const removal = { ...NO_COPIES, name: takes.name };
    return { removal, emptied: 0, unlinked: 0, copiesFailed: errorMessage(error) };
  }
}

/** Takes out every note of one project name in the caller's tenant, with what `forget` takes along;
 * a dry run changes nothing. */
export async function projectNotesRemove(
  ctx: RemovalContext,
  opts: ProjectNotesOptions,
): Promise<ProjectNotesRemoval> {
  const { project, dryRun } = opts;
  assertProjectName(project);
  const base = { project, reader: scopeReaderOf(ctx.actor) };
  const ask = opts.dryRun
    ? { ...base, dryRun: true as const }
    : { ...base, dryRun: false as const, undoPath: opts.nextUndoPath() };
  const done = await removalsOf(ctx.store).removeNotes(scopeOf(ctx), ask);
  if (done.state === 'stays') return { project, state: 'stays', stays: done.stays };
  const global = globalStoreOf(ctx);
  const name = await globalName(ctx, project);
  if (done.state === 'none') {
    const inGlobal = global ? await liveNotes(ctx, global, name) : 0;
    return { project, state: 'none', inGlobal, globalName: name };
  }
  const copies = await copiesStep(ctx, opts, { ...done, name });
  const { rows, store: _store, left: _left, ...counts } = done;
  const { removal, copiesFailed } = copies;
  return {
    project,
    ...counts,
    notes: rows.length,
    emptied: counts.emptied + copies.emptied,
    unlinked: counts.unlinked + copies.unlinked,
    shared: ctx.reach?.isGlobal ? rows.filter(isAutoShared).length : 0,
    copies: removal,
    copiesFailed,
    fileCleanLater: dryRun ? [] : await dropWords(ctx, removal.notes > 0 ? global : undefined),
  };
}

/** Takes one removal back in this store, or with `look` says what that would do. */
export async function projectNotesUndo(ctx: RemovalContext, ask: UndoRemovalAsk) {
  return removalsOf(ctx.store).undoRemoval(scopeOf(ctx), ask);
}

async function dropWords(
  ctx: RemovalContext,
  global: GlobalStore | undefined,
): Promise<FileCleanLater[]> {
  const asForget = { promoted: 'keep' } as const;
  const here = ctx.reach?.isGlobal ? 'global' : 'project';
  return [
    ...(await dropRemovedWords(here, ctx.store, asForget)),
    ...(await dropRemovedWords('global', global, asForget)),
  ];
}
