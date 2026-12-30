// `hippo forget --person` and `--undo`: the look, the question, and each store in its order.
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  findPerson,
  forgetPerson,
  undoForget,
  type PersonForgotten,
} from '../../api/memories/forget-person.js';
import { BadRequestError } from '../../base/errors/api-errors.js';
import { isStoreBusy } from '../../base/ports/store.js';
import type { PersonQuery } from '../../base/ports/store/person.js';
import { without } from '../../base/records/person-name.js';
import { envClaudeCodeSessionId, envHippoSessionId } from '../../base/util/env.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { realpathOfNearest } from '../../host/real-path.js';
import {
  amendUndoFile,
  dropUndoFile,
  nextUndoPath,
  personRuns,
  readUndoFile,
  undoFolder,
  type PersonRun,
  type UndoFile,
} from '../../host/undo-file.js';
import { listRegisteredWorkspaces } from '../../host/workspace-registry.js';
import {
  cleanPersonFiles,
  findPersonFiles,
  type PersonFilesQuery,
} from '../../infra/files/person-files.js';
import { replayCompactions } from '../capture/compaction-record.js';
import { personFileStore } from '../open-store.js';
import { cliApiContext, type CliContext } from './api-context.js';
import { cliGlobalRoot, dropOldUndos } from './cli-global.js';
import { CliExit, fail } from './exit.js';
import { trackedByGit } from './shared.js';
import {
  boolFlag,
  flagValueless,
  hasFlag,
  repeatedFlag,
  type CommandContext,
} from './flag-values.js';
import {
  doneText,
  isToDo,
  lookText,
  NOTHING_FOUND,
  NOTHING_REMOVED,
  notCleanedText,
  refusalText,
  undoneText,
  undoQuestionText,
  type FolderDone,
  type FolderLook,
  type FolderUndone,
  type UnreadFolder,
} from './forget-person-text.js';

/** Where a person answers; a test passes its own. */
export interface PersonTerminal {
  isPerson(): boolean;
  ask(question: string): Promise<string>;
}

const agentVariable = (): string | undefined =>
  envHippoSessionId() !== undefined
    ? 'HIPPO_SESSION_ID'
    : envClaudeCodeSessionId() !== undefined
      ? 'CLAUDE_CODE_SESSION_ID'
      : undefined;

const realTerminal: PersonTerminal = {
  isPerson: () => !!process.stdin.isTTY && !!process.stdout.isTTY && agentVariable() === undefined,
  async ask(question) {
    const { createInterface } = await import('node:readline/promises');
    const lines = createInterface({ input: process.stdin, output: process.stdout });
    // Ctrl+D closes the terminal's input with no answer, which is a no.
    const closed = new Promise<string>((resolve) => lines.once('close', () => resolve('')));
    try {
      return await Promise.race([lines.question(question), closed]);
    } finally {
      lines.close();
    }
  },
};

/** The two forms of `hippo forget` that take no id. */
export async function forgetPersonCommand(
  command: CommandContext,
  terminal: PersonTerminal = realTerminal,
): Promise<void> {
  refuseMixedForms(command);
  await dropOldUndos();
  if (boolFlag(command.flags, 'undo')) await undoNewest(command, terminal);
  else await forget(command, terminal);
}

function refuseMixedForms({ args, flags }: CommandContext): void {
  const form = hasFlag(flags, 'person') ? '--person' : '--undo';
  const own = form === '--person' ? ['person', 'also', 'keep', 'all'] : ['undo'];
  const others = ['undo', 'also', 'keep', 'all', 'archive', 'reason', 'dry-run'];
  const other = others.find((name) => !own.includes(name) && hasFlag(flags, name));
  if (args.length > 0) fail(`hippo forget ${form} takes no memory id. Nothing was changed.`);
  if (other) fail(`hippo forget ${form} does not go with --${other}. Nothing was changed.`);
  const blank = ['also', 'keep'].find(
    (name) => flagValueless(flags, name) || repeatedFlag(flags, name).some((text) => !text.trim()),
  );
  if (blank) fail(`hippo forget: --${blank} needs a value. Nothing was changed.`);
}

/** A store folder of this run, and the words that name it to a person. */
interface Folder {
  readonly root: string;
  readonly name: string;
  readonly isGlobal: boolean;
  readonly inGit: boolean;
  /** None for a home folder with no database: only its text files can name a person. */
  readonly ctx: CliContext | undefined;
  readonly files: PersonFilesQuery;
}

interface Folders {
  readonly global: Folder | undefined;
  readonly projects: readonly Folder[];
  /** Known projects with no store there now; they are named and nothing is made. */
  readonly gone: readonly string[];
}

const hasStore = (root: string): boolean => fs.existsSync(path.join(root, 'hippo.db'));

async function foldersOf(
  { hippoRoot, tenantId }: CommandContext,
  names: readonly string[],
): Promise<Folders> {
  const folder = async (root: string, name: string, isGlobal = false): Promise<Folder> => {
    const store = await personFileStore(root, tenantId);
    const files = { folder: root, tenantId, names, store };
    const inGit = trackedByGit(root, ['.']).length > 0;
    const ctx = hasStore(root) ? cliApiContext(root, tenantId) : undefined;
    return { root, name, isGlobal, inGit, ctx, files };
  };
  const globalRoot = cliGlobalRoot();
  const known = listRegisteredWorkspaces(globalRoot).map((dir) => path.join(dir, '.hippo'));
  const roots = new Set([hippoRoot, ...known].map(realpathOfNearest));
  roots.delete(globalRoot);
  const projects: Folder[] = [];
  const gone: string[] = [];
  for (const root of roots) {
    const name = path.dirname(root);
    if (hasStore(root)) projects.push(await folder(root, name));
    else if (known.map(realpathOfNearest).includes(root)) gone.push(name);
  }
  const home = hasStore(globalRoot) ? 'the global store' : 'the home folder';
  const global = fs.existsSync(globalRoot) ? await folder(globalRoot, home, true) : undefined;
  return { global, projects, gone };
}

function queryOf({ flags }: CommandContext): PersonQuery & { readonly person: string } {
  const [person, ...more] = repeatedFlag(flags, 'person').map((text) => text.trim());
  if (more.length > 0) {
    fail('hippo forget takes one --person. Add each other name with --also. Nothing was changed.');
  }
  if (!person) fail('hippo forget --person needs a name. Nothing was changed.');
  const also = repeatedFlag(flags, 'also').map((text) => text.trim());
  const ids = also.filter((text) => text.startsWith('user:'));
  const names = [person, ...also.filter((text) => !ids.includes(text))];
  return { person, names, ids, keep: repeatedFlag(flags, 'keep').map((id) => id.trim()) };
}

/** Which of `ids` this store holds, live or faded. */
async function heldIds({ ctx }: Folder, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0 || !ctx) return [];
  const { store, tenantId } = ctx;
  const live = await store.entriesByIds(ids, tenantId);
  const faded = await store.dormant.list(tenantId, null, { limit: Number.MAX_SAFE_INTEGER });
  const held = new Set([...live, ...faded].map((row) => row.id));
  return ids.filter((id) => held.has(id));
}

/** Logs `what` failed and gives the reason for the reply, both without the names. */
function whyOf<E>(err: E, names: readonly string[], what: string): string {
  const hide = without(names);
  log.warn(hide(`${what}: ${errorMessage(err)}`), errorFields(err, hide));
  return hide(errorMessage(err));
}

/** The shared copies lead from each project to the global store, and the ids that go there lead
 * back to each project that pulled one. A project that cannot be searched is named in `unread`. */
async function lookAt({ global, projects }: Folders, query: PersonQuery) {
  const found: FolderLook<Folder>[] = [];
  const unread: UnreadFolder[] = [];
  const look = async (folder: Folder, alsoGo: readonly string[]): Promise<FolderLook<Folder>> => ({
    folder,
    alsoGo,
    keeps: !!query.keep?.length,
    found: folder.ctx ? await findPerson(folder.ctx, { ...query, alsoGo }) : NOTHING_FOUND,
    files: findPersonFiles(folder.files),
  });
  const first = query.alsoGo ?? [];
  for (const project of projects) {
    try {
      found.push(await look(project, first));
    } catch (err) {
      // What a person typed is wrong in each store.
      if (err instanceof BadRequestError) throw err;
      const why = whyOf(err, query.names, `could not search ${project.name}`);
      unread.push({ name: project.name, why });
    }
  }
  if (!global) return { looks: found, unread };
  const copies = found.flatMap((one) => one.found.copies);
  const above = await look(global, [...new Set([...first, ...copies])]);
  const again: FolderLook<Folder>[] = [];
  for (const one of found) {
    const alsoGo = [...new Set([...first, ...above.found.goes])];
    const listed = new Set(one.found.goes);
    const pulled = await heldIds(
      one.folder,
      alsoGo.filter((id) => !listed.has(id)),
    );
    again.push(pulled.length > 0 ? await look(one.folder, alsoGo) : { ...one, alsoGo });
  }
  return { looks: [above, ...again], unread };
}

async function refuseUnknownKeeps(
  { looks, unread }: { looks: readonly FolderLook<Folder>[]; unread: readonly UnreadFolder[] },
  keep: readonly string[],
) {
  const held = await Promise.all(looks.map(({ folder }) => heldIds(folder, keep)));
  const unknown = keep.filter((id) => !held.flat().includes(id));
  if (unknown.length > 0) {
    const but = unread.map(({ name }) => ` ${name} could not be searched.`).join('');
    fail(`--keep ${unknown[0]}: no store holds a note with this id.${but} Nothing was changed.`);
  }
}

/** The run that this command ends: the newest one, when it asked for the same and did not end. */
function openRunFor(tenantId: string, query: PersonQuery): PersonRun | undefined {
  const [newest] = personRuns(cliGlobalRoot(), tenantId, new Date()).runs;
  const asked = (one: Pick<PersonQuery, 'names' | 'ids'>) =>
    [...one.names, ...one.ids].sort().join('\n');
  const same = newest && asked(newest) === asked(query);
  return same && !newest.ended ? newest : undefined;
}

/** Marks a run whole, and keeps with its last file what an undo cannot bring back. */
function closeRun({ files }: PersonRun, ended: boolean, filesGone: readonly string[] = []): void {
  const last = files.at(-1);
  for (const file of files) {
    amendUndoFile(file, { ended, filesGone: file === last ? filesGone : [] });
  }
}

/** The notes a run removed for good; what it only changed must not go when the run goes on. */
function goneIn(run: PersonRun): string[] {
  const ids = new Set<string>();
  for (const change of run.files.flatMap((file) => readUndoFile(file).changes)) {
    if (change.table !== 'memories' && change.table !== 'dormant_memories') continue;
    if ('gone' in change) ids.add(String(change.gone.id));
    if ('made' in change) ids.delete(String(change.made.id));
  }
  return [...ids];
}

async function forget(command: CommandContext, terminal: PersonTerminal): Promise<void> {
  const { person, ...asked } = queryOf(command);
  const open = openRunFor(command.tenantId, asked);
  const query = { ...asked, alsoGo: open ? goneIn(open) : [] };
  const folders = await foldersOf(command, query.names);
  const { looks, unread } = await lookAt(folders, query);
  await refuseUnknownKeeps({ looks, unread }, query.keep ?? []);
  const others = { gone: folders.gone, kept: query.keep?.length ?? 0 };
  const all = boolFlag(command.flags, 'all');
  console.log(lookText(looks, query, { all, unread }));
  if (!looks.some((look) => isToDo(look, open !== undefined))) {
    // An agent only looks, and a look at less than everything ends nothing.
    if (open && terminal.isPerson() && others.kept + unread.length === 0) closeRun(open, true);
    console.log(notCleanedText(looks, others));
    if (unread.length > 0) throw new CliExit(1);
    return;
  }
  if (!terminal.isPerson()) {
    console.log(refusalText(asked, agentVariable()));
    throw new CliExit(1);
  }
  const typed = await terminal.ask('\nType the name to delete, or press Enter to stop: ');
  if (typed.trim() !== person) {
    console.log(
      typed.trim() ? 'This is not the same name. Nothing is changed.' : 'Nothing is changed.',
    );
    throw new CliExit(1);
  }
  const runFolder = open?.folder ?? undoFolder(cliGlobalRoot(), new Date());
  const done = await deleteFrom(looks, query, runFolder);
  const of = looks.length + unread.length;
  report(command.tenantId, done, { query, runFolder, of, unread, others });
}

interface RunEnd {
  readonly query: PersonQuery;
  readonly runFolder: string;
  /** How many store folders the run has. */
  readonly of: number;
  readonly unread: readonly UnreadFolder[];
  readonly others: { readonly gone: readonly string[]; readonly kept: number };
}

/** Says what is deleted first, so no later trouble can hide it, and then marks how the run ended. */
function report(
  tenantId: string,
  done: readonly FolderDone<Folder>[],
  { query, runFolder, of, unread, others }: RunEnd,
): void {
  const { runs } = personRuns(cliGlobalRoot(), tenantId, new Date());
  const run = runs.find(({ folder }) => folder === runFolder);
  const written = (run?.files ?? []).map((file) => fs.statSync(file).mtimeMs);
  const since = new Date(Math.min(Date.now(), ...written));
  console.log(doneText(done, { undoFolder: run?.folder, ids: query.ids, of, unread, since }));
  const after = done.map(({ look, removed, files }) => ({
    folder: look.folder,
    found: removed?.left ?? look.found,
    files,
  }));
  console.log(notCleanedText(after, others));
  const ended = done.length === of && done.every((one) => one.state === 'done');
  const filesGone = done.flatMap((one) => one.filesGone);
  try {
    if (run) closeRun(run, ended, filesGone);
  } catch (err) {
    // The notes are gone by now, and an undo works without this mark.
    const why = whyOf(err, query.names, 'the end of the run is not written');
    console.log(`! The end of this run is not written, but an undo works. The error: ${why}`);
    throw new CliExit(1);
  }
  if (!ended) throw new CliExit(1);
}

/** The global store goes first: only the project rows lead to a copy there with no name in it, so
 * while it is not done no project may change. */
async function deleteFrom(
  looks: readonly FolderLook<Folder>[],
  query: PersonQuery,
  runFolder: string,
): Promise<FolderDone<Folder>[]> {
  const done: FolderDone<Folder>[] = [];
  for (const look of looks) {
    const one = await deleteOne(look, query, runFolder);
    done.push(one);
    if (!one.removed && look.folder.isGlobal) break;
  }
  return done;
}

async function deleteOne(
  look: FolderLook<Folder>,
  query: PersonQuery,
  runFolder: string,
): Promise<FolderDone<Folder>> {
  const { folder, alsoGo } = look;
  const undoPath = nextUndoPath(runFolder);
  const untouched = { look, filesGone: [], files: look.files };
  const { ctx } = folder;
  let removed: PersonForgotten = NOTHING_REMOVED;
  try {
    if (ctx) {
      const hooks = { undoPath, importSpool: () => importSpool(folder.root, ctx) };
      removed = await forgetPerson(ctx, { ...query, alsoGo }, hooks);
    }
  } catch (err) {
    const why = whyOf(err, query.names, `nothing is changed in ${folder.name}`);
    if (isStoreBusy(err)) return { ...untouched, state: 'busy' };
    return { ...untouched, state: 'failed', why };
  }
  try {
    const { cleaned, left } = cleanPersonFiles(folder.files);
    // The rule page has no row behind it, so an undo cannot write its old text.
    const lost = cleaned.filter(({ file, fate }) => fate === 'delete' || file === 'rule-page.json');
    const filesGone = lost.map(({ file }) => file);
    const again = { ...look, found: removed.left ?? look.found, files: left };
    const state = removed.left === null ? 'unsearched' : isToDo(again, false) ? 'left' : 'done';
    return { look, state, removed, filesGone, files: left };
  } catch (err) {
    // The notes are gone by now, so the other stores still get their turn.
    whyOf(err, query.names, `${folder.name}: could not clean its files`);
    return { ...untouched, state: 'files', removed };
  }
}

const importSpool = (root: string, ctx: CliContext): Promise<number> =>
  replayCompactions({ root, store: ctx.store, tenantId: ctx.tenantId }, (message, fields) =>
    log.warn(`compaction replay: ${message}`, fields),
  );

async function undoNewest(command: CommandContext, terminal: PersonTerminal): Promise<void> {
  const { runs, unread } = personRuns(cliGlobalRoot(), command.tenantId, new Date());
  for (const file of unread) console.log(`! ${file} cannot be read, so it is left out.`);
  // A run whose stores are all gone must not stand in front of an older one.
  const run = runs.find(({ stores }) => stores.some(hasStore)) ?? runs[0];
  if (!run) {
    const other = unread.length > 0 ? 'No other delete' : 'No delete';
    console.log(`${other} to take back: undo files stay for 7 days. Nothing is changed.`);
    if (unread.length > 0) throw new CliExit(1);
    return;
  }
  console.log(undoQuestionText(run));
  if (!terminal.isPerson()) {
    console.log(refusalText(undefined, agentVariable()));
    throw new CliExit(1);
  }
  const typed = await terminal.ask('Type the name again, or press Enter to stop: ');
  if (typed.trim() !== run.names[0]) {
    console.log(
      typed.trim() ? 'This is not the same name. Nothing is changed.' : 'Nothing is changed.',
    );
    throw new CliExit(1);
  }
  const undone: FolderUndone[] = unread
    .filter((file) => path.dirname(file) === run.folder)
    .map((name) => ({
      name,
      state: 'failed',
      why: 'the file cannot be read',
      filesGone: [],
      changes: [],
    }));
  // Last file first: a run that went on changed what an earlier part of it had left.
  for (const file of [...run.files].reverse()) undone.push(await undoOne(command.tenantId, file));
  console.log(undoneText(undone));
  if (undone.some(({ state }) => state !== 'done')) throw new CliExit(1);
}

async function undoOne(tenantId: string, file: string): Promise<FolderUndone> {
  const undo = readUndoFile(file);
  const name = undo.store === cliGlobalRoot() ? 'the global store' : path.dirname(undo.store);
  const { filesGone = [], changes } = undo;
  const base = { name, filesGone, changes };
  if (!hasStore(undo.store)) return { ...base, state: 'gone' };
  try {
    const result = await undoForget(cliApiContext(undo.store, tenantId), undo);
    await rewriteFiles(undo);
    dropUndoFile(file);
    return { ...base, state: 'done', result };
  } catch (err) {
    const why = whyOf(err, undo.names, `nothing is back in ${name}`);
    if (isStoreBusy(err)) return { ...base, state: 'busy' };
    return { ...base, state: 'failed', why };
  }
}

/** The rows are back, and the mirrors that wait are on the store's list: a later command ends it. */
async function rewriteFiles({ store, tenant, names }: UndoFile): Promise<void> {
  try {
    (await personFileStore(store, tenant)).rewrite();
  } catch (err) {
    whyOf(err, names, `${store}: text files not written yet`);
  }
}
