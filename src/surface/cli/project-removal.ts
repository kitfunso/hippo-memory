// `hippo projects remove`: what a removal of one project's notes takes and leaves.
import * as path from 'node:path';
import * as api from '../../api/objects/project-removal.js';
import { nextUndoPath, undoFolder } from '../../host/undo-file.js';
import type { CliContext } from './api-context.js';
import { cliGlobalRoot } from './cli-global.js';
import { type CliFlags, boolFlag } from './flag-values.js';
import { printError } from './output.js';
import { removalLines } from '../render/also-removed.js';

const USAGE = 'Usage: hippo projects remove <name> [--undo] [--apply] [--global] [--json]';
const NOTHING = 'Nothing was changed.';

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const them = (n: number): string => (n === 1 ? 'it' : 'them');
const COPY = ['copy in the global store', 'copies in the global store'] as const;
const told = (lines: readonly (string | false)[]): string[] =>
  lines.filter((line) => line !== false);
const listed = (parts: readonly (string | false)[]): string => told(parts).join(', ');
const some = (n: number, one: string, many?: string) => n > 0 && count(n, one, many);

type Removal = Extract<api.ProjectNotesRemoval, { state: 'takes' }>;
type Staying = Removal['stays'];
type Missing = Extract<api.ProjectNotesRemoval, { state: 'none' }>;

function stayLines({ record, reader }: Staying, one: string, many?: string): string[] {
  return told([
    record > 0 && `Stays: ${count(record, one, many)} behind a decision or another record.`,
    reader > 0 &&
      `Stays: ${count(reader, one, many)} in a personal or restricted scope, not yours to remove.`,
  ]);
}

/** 'policies' to 'policy', 'processes' to 'process', 'decisions' to 'decision'. */
const singular = (many: string): string => many.replace(/ies$/, 'y').replace(/(ss)es$|s$/, '$1');

function notTakenLine({ sessions, records, ...rows }: Removal['notTaken']): string {
  const kinds = Object.entries(records).map(([table, n]) => {
    const many = table.replaceAll('_', ' ');
    return count(n, singular(many), many);
  });
  return `Hippo does not take: ${listed([
    sessions > 0 ? `session logs of ${count(sessions, 'session')}` : 'session logs',
    rows.handoffs > 0 ? count(rows.handoffs, 'handoff') : 'handoffs',
    ...(kinds.length > 0 ? kinds : ['decisions and other records']),
    some(rows.snapshots, 'task snapshot'),
    some(rows.failures, 'failure record'),
    some(rows.compactions, 'compaction record'),
  ])}.`;
}

function whatWent(r: Removal, apply: boolean): string[] {
  const did = apply ? 'Removed' : 'Would remove';
  const kinds = listed([
    some(r.faded, 'faded', 'faded'),
    some(r.raw, 'raw', 'raw'),
    some(r.made, 'that hippo made from them', 'that hippo made from them'),
  ]);
  return told([
    `${did} ${count(r.notes, 'note')} of ${r.project}${kinds && `: ${kinds}`}.`,
    r.copies.notes > 0 && `${did} ${count(r.copies.notes, ...COPY)}.`,
    r.emptied > 0 &&
      `${did} the text of ${count(r.emptied, 'compaction record')}, of all projects, as hippo forget does.`,
  ]);
}

function whatStays({ stays, copies, unlinked, notTaken }: Removal, apply: boolean): string[] {
  const link = apply ? 'lost its link' : 'would lose its link';
  return told([
    ...stayLines(stays, 'note'),
    ...stayLines(copies.stays, ...COPY),
    copies.others > 0 &&
      `Stays: ${count(copies.others, ...COPY)} with the name of another project.`,
    copies.left > 0 &&
      `Stays: ${count(copies.left, 'note')} of ${copies.name} in the global store. Recall here still reads ` +
        `${them(copies.left)}, and the next hippo sync can bring ${them(copies.left)} here again; ` +
        `hippo projects remove ${pasteable(copies.name)} --global takes ${them(copies.left)} too.`,
    unlinked > 0 &&
      `Stays: ${count(unlinked, 'decision or other record', 'decisions or other records')} that ` +
        `${link} to a note hippo made.`,
    notTakenLine(notTaken),
  ]);
}

function whatComesBack({ imported, shared }: Removal): string[] {
  return told([
    imported > 0 &&
      `${count(imported, 'note')} came from an agent's own files: the next sync brings ${them(imported)} ` +
        `back while the files hold ${them(imported)}.`,
    shared > 0 &&
      `${count(shared, 'note')} came from a project's own store: the next hippo sleep there can share ` +
        `${them(shared)} again while that store holds ${them(shared)}.`,
  ]);
}

interface Asked {
  readonly apply: boolean;
  readonly global: boolean;
  readonly command?: string;
}

function noneLines({ project, inGlobal, globalName }: Missing): string[] {
  return told([
    `No notes of ${project} here. ${NOTHING}`,
    inGlobal > 0 &&
      `${count(inGlobal, 'note')} of ${globalName} ${inGlobal === 1 ? 'is' : 'are'} in the global store: ` +
        `hippo projects remove ${pasteable(globalName)} --global shows ${them(inGlobal)}.`,
  ]);
}

function wayBack({ apply, command }: Asked): string[] {
  if (!apply) return [NOTHING, 'With --apply you can take the removal back for 7 days.'];
  return [
    `To take this back within 7 days: ${command}`,
    `Until then the undo files under ${path.join(cliGlobalRoot(), 'undo')} hold the removed text.`,
    'Any older copy in .hippo/backups/ still holds the text.',
  ];
}

function removeLines(r: api.ProjectNotesRemoval, asked: Asked): string[] {
  if (r.state === 'none') return noneLines(r);
  if (r.state === 'stays') {
    return [`No note of ${r.project} can be removed. ${NOTHING}`, ...stayLines(r.stays, 'note')];
  }
  const later = removalLines({ fileCleanLater: r.fileCleanLater }, '').map((line) => line.trim());
  return [
    ...whatWent(r, asked.apply),
    ...whatStays(r, asked.apply),
    ...whatComesBack(r),
    ...told([
      asked.global &&
        "Copies that hippo sync brought into a project's own store can stay there: run this command there too.",
    ]),
    ...later,
    ...wayBack(asked),
  ];
}

/** The notes are out and the copies are not, so both ways on are named. */
function failedLines({ copiesFailed, copies, project }: Removal, command: string): string[] {
  return [
    `! The notes are out of this store. The copies in the global store stay: ${copiesFailed}`,
    `To take the notes back: ${command}`,
    `To remove the copies too: hippo projects remove ${pasteable(copies.name || project)} --global --apply`,
  ];
}

/** The name for a person to paste. It can come from a cloned repo, so one that a shell may read as
 * code is not printed into a command. */
export function pasteable(name: string): string {
  if (/^[\p{L}\p{N}._/~-]+$/u.test(name)) return name;
  return /^[\p{L}\p{N}._/~ -]+$/u.test(name) ? `"${name}"` : '<name>';
}

/** Shows what a removal would take, or takes it. */
export async function projectsRemove(
  ctx: CliContext,
  args: readonly string[],
  flags: CliFlags,
): Promise<void> {
  const project = args[1] ?? '';
  if (project.trim() === '') {
    printError(USAGE);
    process.exitCode = 1;
    return;
  }
  const apply = boolFlag(flags, 'apply');
  const json = boolFlag(flags, 'json');
  if (boolFlag(flags, 'undo')) {
    // The undo takes back both stores by itself, and --global would look under one name only.
    if (boolFlag(flags, 'global')) {
      printError(`--undo takes back both stores: run it without --global. ${NOTHING}`);
      process.exitCode = 1;
      return;
    }
    const { projectsUndoRemove } = await import('./project-removal-undo.js');
    return projectsUndoRemove(ctx, { project, shown: pasteable(project), apply, json });
  }
  const global = boolFlag(flags, 'global');
  const folder = undoFolder(cliGlobalRoot(), new Date());
  const done = await api.projectNotesRemove(
    ctx,
    apply
      ? { project, dryRun: false, nextUndoPath: () => nextUndoPath(folder) }
      : { project, dryRun: true },
  );
  const failed = done.state === 'takes' && done.copiesFailed !== undefined;
  const command =
    apply && done.state === 'takes'
      ? `hippo projects remove ${pasteable(project)} --undo --apply`
      : undefined;
  if (done.state !== 'takes' || failed) process.exitCode = 1;
  if (json) return console.log(JSON.stringify({ ...done, command }, null, 2));
  const message = removeLines(done, { apply, global, command }).join('\n');
  if (done.state !== 'takes') return printError(message);
  console.log(message);
  if (failed) printError(failedLines(done, command!).join('\n'));
}
