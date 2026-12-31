import { errorMessage } from '../../base/util/log.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import {
  UNPROVEN_REMOVAL,
  type CopyBackup,
  type Removal,
  type RemovedProject,
  type StayingNotes,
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

export interface ProjectNotesOptions {
  readonly project: string;
  readonly dryRun: boolean;
}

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
export type ProjectNotesRemoval = { readonly project: string } & (
  | { readonly state: 'none' }
  | { readonly state: 'stays'; readonly stays: StayingNotes }
  | (Omit<Takes, 'store' | 'copyBackup' | 'rows' | 'left'> & {
      readonly notes: number;
      /** Rows of the global store that a project's own store shared: its next sleep can do so again. */
      readonly shared: number;
      readonly copies: CopiesRemoval;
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
type Removals = Required<Pick<ProjectTags, 'originTallies' | 'removeNotes' | 'putBackNotes'>>;

/** The removal methods, which a store written before them leaves out. */
function removalsOf({ kind, projectTags }: Pick<GlobalStore, 'kind' | 'projectTags'>): Removals {
  if (projectTags?.removeNotes && projectTags.putBackNotes) {
    const { originTallies, removeNotes, putBackNotes } = projectTags;
    return { originTallies, removeNotes, putBackNotes };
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
  readonly copyBackup?: CopyBackup;
  readonly removal: CopiesRemoval;
  /** What the step did to other records of the global store. */
  readonly emptied: number;
  readonly unlinked: number;
}

/** Takes out, or looks at, the copies in the global store of the rows that go here. */
async function removeCopies(
  ctx: RemovalContext,
  { project, dryRun }: ProjectNotesOptions,
  { rows, store: of }: Takes,
): Promise<Copies> {
  const global = globalStoreOf(ctx);
  const nothing = { emptied: 0, unlinked: 0 };
  if (global === undefined) return { ...nothing, removal: { ...NO_COPIES, name: project } };
  const home = await ctx.store.folderFiles?.home();
  const name = (home && sharedOrigin(home, { originProject: project })) ?? project;
  const live = await liveNotes(ctx, global, name);
  const { ids, others } = await copiesOf(ctx, global, { rows, names: [name, project] });
  const none = { ...NO_COPIES, name, left: live, others };
  if (dryRun && ids.length === 0) return { ...nothing, removal: none };
  const ask = { project, reader: scopeReaderOf(ctx.actor), dryRun, copies: { of, ids, name } };
  const done = await removalsOf(global).removeNotes(scopeOf(ctx), ask);
  const { copyBackup } = done;
  if (done.state === 'none') return { ...nothing, copyBackup, removal: none };
  const removal = { ...none, stays: done.stays };
  if (done.state === 'stays') return { ...nothing, copyBackup, removal };
  return {
    copyBackup,
    removal: { ...removal, notes: done.rows.length, left: done.left },
    emptied: done.emptied,
    unlinked: done.unlinked,
  };
}

const COPIES_GONE =
  'The copies in the global store are gone, the notes are still here. Run the same command ' +
  'again to finish.';

/** Takes the notes themselves out; the copies are gone by now, so a failure says how to go on. */
async function removeOwn(
  ctx: RemovalContext,
  project: string,
  { copyBackup, removal }: Copies,
): Promise<Removal> {
  const ask = { project, reader: scopeReaderOf(ctx.actor), dryRun: false, copyBackup };
  try {
    return await removalsOf(ctx.store).removeNotes(scopeOf(ctx), ask);
  } catch (error) {
    if (removal.notes === 0) throw error;
    const failure = await undoCopies(ctx, copyBackup?.file);
    if (failure === undefined) throw error;
    const why = `${errorMessage(error)}. Could not put the copies back: ${failure}`;
    throw new Error(`${why}. ${COPIES_GONE}`, { cause: error });
  }
}

/** Puts the copies back that the first step took; the answer is why it could not. */
async function undoCopies(
  ctx: RemovalContext,
  file: RemovedProject | undefined,
): Promise<string | undefined> {
  const global = globalStoreOf(ctx);
  if (!file || !global) return 'nothing saved them';
  const ask = { file, part: 'copies', reader: scopeReaderOf(ctx.actor), dryRun: false } as const;
  try {
    await removalsOf(global).putBackNotes(scopeOf(ctx), ask);
    return undefined;
  } catch (error) {
    return errorMessage(error);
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
  const ask = { project, reader: scopeReaderOf(ctx.actor), dryRun: true };
  const look = await removalsOf(ctx.store).removeNotes(scopeOf(ctx), ask);
  if (look.state === 'none') return { project, state: 'none' };
  if (look.state === 'stays') return { project, state: 'stays', stays: look.stays };
  const copies = await removeCopies(ctx, opts, look);
  const done = dryRun ? look : await removeOwn(ctx, project, copies);
  if (done.state !== 'takes') {
    // Another command took the notes out since the look, or put a record on each.
    if (copies.removal.notes > 0) {
      throw new Error(
        `Another command changed the notes of ${project} meanwhile. The copies in the global store ` +
          'are gone. Run the same command again after restoring the project name.',
      );
    }
    return done.state === 'none'
      ? { project, state: 'none' }
      : { project, state: 'stays', stays: done.stays };
  }
  const { rows, store: _store, copyBackup: _copyBackup, left: _left, ...counts } = done;
  const global = globalStoreOf(ctx);
  return {
    project,
    ...counts,
    notes: rows.length,
    emptied: counts.emptied + copies.emptied,
    unlinked: counts.unlinked + copies.unlinked,
    shared: ctx.reach?.isGlobal ? rows.filter(isAutoShared).length : 0,
    copies: copies.removal,
    fileCleanLater: dryRun
      ? []
      : await dropWords(ctx, copies.removal.notes > 0 ? global : undefined),
  };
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

/** The file's rows that name a person whom `hippo forget --person` took out since. Both stores are
 * asked: a forget marks the name only where it found it. */
async function namesForgotten(ctx: RemovalContext, file: RemovedProject): Promise<string[]> {
  const rows = [...file.notes, ...file.copies];
  const checks = rows.map(({ content, lead_in: leadIn }) => ({
    row: { content, leadIn },
    projectNames: [],
    saidAt: file.savedAt,
    onlyNames: true as const,
  }));
  const stores = [ctx.store, globalStoreOf(ctx)];
  const answers = await Promise.all(
    stores.map((store) => store?.rejections?.forgottenAmong?.(ctx.tenantId, checks)),
  );
  return rows.flatMap(({ id }, i) => (answers.some((held) => held?.[i]) ? [id] : []));
}

/** Verify both stores and the caller's rights before putting back a single copy. */
export async function putBackProject(ctx: RemovalContext, file: RemovedProject, dryRun: boolean) {
  if (file.tenant !== ctx.tenantId || !file.notes.length) throw new Error(UNPROVEN_REMOVAL);
  const global = file.copies.length ? globalStoreOf(ctx) : undefined;
  if (file.copies.length && !global) throw new Error(UNPROVEN_REMOVAL);
  const reader = scopeReaderOf(ctx.actor);
  const restore = async (trial: boolean, named?: readonly string[]) => {
    const ask = { file, reader, dryRun: trial };
    const scope = scopeOf(ctx);
    // First here, so a copy never comes back before the rejections of this store are read.
    const here = await removalsOf(ctx.store).putBackNotes(scope, { ...ask, named, part: 'notes' });
    const { rejected, stayOut } = here;
    const there =
      global &&
      (await removalsOf(global).putBackNotes(scope, { ...ask, part: 'copies', rejected, stayOut }));
    const inGlobal = ctx.reach?.isGlobal === true;
    return {
      notes: here.restored,
      copies: there?.restored ?? 0,
      skipped: here.skipped + (there?.skipped ?? 0),
      already: here.already + (there?.already ?? 0),
      // The copies first: a reject in the project also takes the copy of its note.
      holding: [
        ...(there?.holding ?? []).map((row) => ({ ...row, global: true })),
        ...here.holding.map((row) => ({ ...row, global: inGlobal })),
      ],
    };
  };
  // The look proves the file, so its rows can be read here.
  await restore(true);
  return restore(dryRun, await namesForgotten(ctx, file));
}
