// `hippo projects remove <name> --undo`: every removal of that name from the last 7 days, newest first.
import * as path from 'node:path';
import { globalName, projectNotesUndo } from '../../api/objects/project-removal.js';
import { isStoreBusy } from '../../base/ports/store.js';
import type { Change, UndoResult } from '../../base/ports/store/undo.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { realpathOfNearest } from '../../host/real-path.js';
import { dropUndoFile, projectUndoFiles, type ProjectUndo } from '../../host/undo-file.js';
import { cliApiContext, type CliContext } from './api-context.js';
import { cliGlobalRoot, dropOldUndos } from './cli-global.js';
import { printError } from './output.js';

interface Asked {
  readonly project: string;
  /** The name as it can be pasted into a command. */
  readonly shown: string;
  readonly apply: boolean;
  readonly json: boolean;
}

const BUSY = 'A store is busy. Run the same command again.';

const storeName = (store: string): string =>
  store === cliGlobalRoot() ? 'the global store' : path.dirname(store);

function ask(
  { tenantId }: CliContext,
  { undo }: ProjectUndo,
  part: { changes: readonly Change[]; deletedAt?: string; look: boolean },
): Promise<UndoResult | null> {
  const { run, project, store } = undo;
  return projectNotesUndo(cliApiContext(store, tenantId), { run, project, ...part });
}

/** The notes a file's removal took, without those it wrote itself. */
function notesIn(changes: readonly Change[]): number {
  const ids = new Set<string>();
  for (const change of changes) {
    if (change.table !== 'memories' && change.table !== 'dormant_memories') continue;
    if ('gone' in change) ids.add(String(change.gone.id));
    if ('made' in change) ids.delete(String(change.made.id));
  }
  return ids.size;
}

interface Looked {
  readonly one: ProjectUndo;
  /** Why this file brings nothing back. */
  readonly skip?: string;
  /** True when a text it would bring back was rejected since. */
  readonly barred: boolean;
}

/** Each store is shown the changes of its whole run, so a text rejected in one of them counts. */
async function look(
  ctx: CliContext,
  one: ProjectUndo,
  all: readonly ProjectUndo[],
): Promise<Looked> {
  const run = all.filter(({ undo }) => undo.run === one.undo.run).reverse();
  const changes = run.flatMap(({ undo }) => undo.changes);
  const found = await ask(ctx, one, { changes, deletedAt: run[0]?.undo.deletedAt, look: true });
  if (!found) {
    const name = storeName(one.undo.store);
    const skip = `! ${name} has no record of that removal, so ${one.file} brings nothing back.`;
    return { one, barred: false, skip };
  }
  const barred = found.barred.length > 0 || Object.keys(found.barredRecords).length > 0;
  return { one, barred };
}

const plural = (n: number): string => `${n} ${n === 1 ? 'note' : 'notes'}`;

interface Undone {
  readonly lines: readonly string[];
  readonly notes: number;
  readonly failed: boolean;
}

function missedLine(name: string, { missed, stayed, lostColumns }: UndoResult): string[] {
  const rows = Object.values(missed).reduce((sum, n) => sum + n, 0) + stayed.length;
  return [
    ...(rows > 0 ? [`! ${name}: ${rows} changed since the removal and did not come back.`] : []),
    ...(lostColumns.length > 0 ? [`! Not back: ${lostColumns.join(', ')}.`] : []),
  ];
}

/** Takes each file back in its own store and drops it; a store that fails keeps its older files too. */
async function takeBack(
  ctx: CliContext,
  project: string,
  files: readonly Looked[],
): Promise<Undone> {
  const lines: string[] = [];
  const stuck = new Set<string>();
  let notes = 0;
  for (const { one, skip } of files) {
    const { store, changes, deletedAt } = one.undo;
    if (skip !== undefined || stuck.has(store)) continue;
    const name = storeName(store);
    try {
      const result = await ask(ctx, one, { changes, deletedAt, look: false });
      if (!result) continue;
      dropUndoFile(one.file);
      notes += result.notes;
      lines.push(`Brought back ${plural(result.notes)} of ${project} in ${name}.`);
      lines.push(...missedLine(name, result));
    } catch (err) {
      stuck.add(store);
      log.warn(`could not undo in ${name}: ${errorMessage(err)}`, errorFields(err));
      lines.push(isStoreBusy(err) ? `! ${BUSY}` : `! ${name}: ${errorMessage(err)}`);
    }
  }
  return { lines, notes, failed: stuck.size > 0 };
}

function fail(lines: readonly string[]): void {
  printError(lines.join('\n'));
  process.exitCode = 1;
}

const REJECTED = [
  'Nothing comes back: a text of this removal was rejected since.',
  'hippo rejections lists it, and hippo unreject <digest> allows it again.',
  'Add --global to both for a text rejected in the global store.',
];

/** The dry run: counts per store, and what this folder cannot take back. */
function preview(
  { project, json }: Pick<Asked, 'project' | 'json'>,
  usable: readonly Looked[],
  skipped: readonly string[],
  elsewhere: readonly string[],
): void {
  if (elsewhere.length > 0) process.exitCode = 1;
  const counts = usable.map(
    ({ one }) => [storeName(one.undo.store), notesIn(one.undo.changes)] as const,
  );
  if (json) {
    const notes = counts.reduce((sum, [, n]) => sum + n, 0);
    return console.log(JSON.stringify({ project, applied: false, notes, elsewhere }, null, 2));
  }
  const lines = counts.map(
    ([name, n]) => `Would bring back ${plural(n)} of ${project} in ${name}.`,
  );
  const end = 'Nothing was changed. Add --apply to bring them back.';
  console.log([...lines, ...skipped, end].join('\n'));
  if (elsewhere.length > 0) printError(elsewhere.join('\n'));
}

/** A run that removed from another folder's store is taken back there only: from outside, its name
 * in the global store is not known. A run with --global alone belongs to no folder. */
function byFolder(files: readonly ProjectUndo[], hippoRoot: string) {
  const here = realpathOfNearest(hippoRoot);
  const global = realpathOfNearest(cliGlobalRoot());
  const away = new Map<string, string>();
  let ofHere = false;
  for (const { undo } of files) {
    const store = realpathOfNearest(undo.store);
    if (store === global) continue;
    if (store === here) ofHere = true;
    else away.set(undo.run, path.dirname(undo.store));
  }
  const mine = files.filter(({ undo }) => !away.has(undo.run));
  return { mine, folders: [...new Set(away.values())], ofHere };
}

/** Shows what an undo would bring back, or brings it back. */
export async function projectsUndoRemove(
  ctx: CliContext,
  { project, shown, apply, json }: Asked,
): Promise<void> {
  await dropOldUndos();
  const { files, unread } = projectUndoFiles(cliGlobalRoot(), ctx.tenantId, new Date());
  for (const file of unread) printError(`! ${file} cannot be read, so it is left out.`);
  // A removal with --global is recorded under the name the global store has for this folder.
  const names = [project, await globalName(ctx, project)];
  const named = files.filter(({ undo }) => names.includes(undo.project));
  const { mine, folders, ofHere } = byFolder(named, ctx.hippoRoot);
  const elsewhere = folders.map(
    (folder) =>
      `! To take back the removal made there, run hippo projects remove ${shown} --undo --apply in ${folder}.`,
  );
  if (folders.length > 0 && !ofHere) return fail([...elsewhere, 'Nothing was changed.']);
  if (mine.length === 0) {
    return fail([
      `No removal of ${project} to take back: undo files stay for 7 days. Nothing was changed.`,
    ]);
  }
  let looked: Looked[];
  try {
    looked = [];
    for (const one of mine) looked.push(await look(ctx, one, mine));
  } catch (err) {
    if (!isStoreBusy(err)) throw err;
    log.warn(`undo of a project removal waits: ${errorMessage(err)}`, errorFields(err));
    return fail([`${BUSY} Nothing was changed.`]);
  }
  const skipped = looked.flatMap(({ skip }) => skip ?? []);
  if (looked.some(({ barred }) => barred)) return fail([...REJECTED, ...skipped]);
  const usable = looked.filter(({ skip }) => skip === undefined);
  if (usable.length === 0) return fail([...skipped, 'Nothing was changed.']);
  if (!apply) return preview({ project, json }, usable, skipped, elsewhere);
  const done = await takeBack(ctx, project, looked);
  const partial = done.failed || elsewhere.length > 0;
  if (partial) process.exitCode = 1;
  const lines = [...done.lines, ...skipped, ...elsewhere];
  if (json) {
    console.log(JSON.stringify({ project, applied: true, notes: done.notes, lines }, null, 2));
  } else if (partial) printError(lines.join('\n'));
  else console.log(lines.join('\n'));
}
