// Joins the steps of one file in a turn: its commits, then the file tools' edits, then the disk.
import * as fs from 'node:fs';
import type { TurnFile } from '../../base/guards/turn-work.js';
import { errorCode, errorFields, errorMessage, log } from '../../base/util/log.js';
import { isNetworkPath } from './shell-files.js';

export const MAX_FILE_CHARS = 400_000;
const GONE_WINDOW_MS = 10 * 60_000;

export interface TurnEdit {
  /** When the file was written, in ms. */
  readonly at: number;
  readonly file: TurnFile;
}

/** One file as a commit left it; a later edit of the same file counts from `until`. */
export interface CommitFile {
  readonly until: number;
  readonly file: TurnFile;
}

/** What the turn did to one file. */
export interface FileChange {
  /** An edit from before this time is already in the commit. */
  readonly until: number;
  /** A file tool wrote it after its last commit, so the disk has the last word. */
  readonly isEdited: boolean;
  readonly file: TurnFile;
}

/** One key for each spelling of a path that the file system reads as the same file. */
export const fileKey = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

export function linesOf(text: string): string[] {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map((l) => l.replace(/\r$/, ''));
}

/** The text of a file; null for a binary, long or unreadable one. */
export function textAt(file: string): string | null {
  let text: string;
  try {
    // A character takes at most 4 bytes, so a larger file is too long without a read.
    if (fs.statSync(file).size > MAX_FILE_CHARS * 4) return null;
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    log.debug(`turn reader: cannot read a file: ${errorMessage(err)}`, errorFields(err));
    return null;
  }
  return text.length > MAX_FILE_CHARS || text.includes('\0') ? null : text;
}

const spaced = (line: string): string => line.replace(/^\t+/, (tabs) => '  '.repeat(tabs.length));

/** `lines` of a tool's patch, which writes leading tabs as spaces, as the text `known` holds them. */
export function realLines(lines: readonly string[], known: readonly string[]): readonly string[] {
  const tabbed = known.filter((line) => line.startsWith('\t'));
  if (tabbed.length === 0) return lines;
  const exact = new Set(known);
  const real = new Map(tabbed.map((line) => [spaced(line), line]));
  return lines.map((line) => (exact.has(line) ? line : (real.get(line) ?? line)));
}

/** The lines of `a` without those of `b`, counted: one line of `b` takes away one of `a`. */
function minus(a: readonly string[], b: readonly string[], key = spaced): string[] {
  const left = new Map<string, number>();
  for (const line of b) left.set(key(line), (left.get(key(line)) ?? 0) + 1);
  return a.filter((each) => {
    const count = left.get(key(each)) ?? 0;
    if (count > 0) left.set(key(each), count - 1);
    return count === 0;
  });
}

/** Two steps as one: a line that one step added and the next took out is gone. */
function stacked(was: TurnFile, step: TurnFile): TurnFile {
  const kept = was.status === 'D' ? 'M' : was.status;
  return {
    path: was.path,
    status: step.status === 'D' ? 'D' : kept,
    added: [...minus(was.added, step.removed), ...minus(step.added, was.removed)],
    removed: [...minus(was.removed, step.added), ...minus(step.removed, was.added)],
    before: was.before,
    after: step.after,
  };
}

/** The commits, oldest first, then every edit made after the last commit of its file. */
export function foldSteps(
  commits: readonly CommitFile[],
  edits: readonly TurnEdit[],
): Map<string, FileChange> {
  const out = new Map<string, FileChange>();
  for (const { until, file } of commits) {
    const was = out.get(fileKey(file.path));
    const next = was ? stacked(was.file, file) : file;
    out.set(fileKey(file.path), { until, isEdited: false, file: next });
  }
  for (const { at, file } of edits) {
    const was = out.get(fileKey(file.path));
    if (was && at < was.until) continue;
    const next = was ? stacked(was.file, file) : file;
    out.set(fileKey(file.path), { until: was?.until ?? 0, isEdited: true, file: next });
  }
  return out;
}

/** Puts what git shows of a file that only the shell wrote on top of its commits. */
export function stackShell(changes: Map<string, FileChange>, file: TurnFile): void {
  const was = changes.get(fileKey(file.path));
  const next = was ? stacked(was.file, file) : file;
  changes.set(fileKey(file.path), { until: was?.until ?? 0, isEdited: false, file: next });
}

/** The file with what `disk` shows after the tools. */
function seenOn(disk: string, file: TurnFile): TurnFile {
  const lines = linesOf(disk);
  if (file.after === null) {
    // No whole text: a line of the tools counts while the disk holds it, in the disk's own form.
    const added = realLines(minus(file.added, minus(file.added, lines)), lines);
    // With every added line in place nothing was taken back; else a removed line may be back.
    const holds = added.length > 0 && added.length === file.added.length;
    // Claude Code records no old text for a long file, so the finished file is the only whole text.
    return {
      ...file,
      added,
      removed: holds ? file.removed : minus(file.removed, lines),
      after: disk,
    };
  }
  if (file.after.replaceAll('\r\n', '\n') === disk) return file;
  const after = linesOf(file.after);
  // Two whole texts compare as they stand: a formatter can change spaces to tabs.
  const [added, removed] = [minus(lines, after, String), minus(after, lines, String)];
  return stacked(file, { ...file, status: 'M', added, removed, after: disk });
}

/** The file with what the disk shows after the tools; none when it went away during the turn. */
export function onDisk(file: TurnFile, end: string): TurnFile[] {
  // A lookup of a share would call its host.
  if (isNetworkPath(file.path)) return [file];
  try {
    if (fs.statSync(file.path).mtimeMs > Date.parse(end)) return [file];
  } catch (err) {
    // A late check cannot tell a file the turn deleted from one that went away later.
    const fresh = Date.now() - Date.parse(end) < GONE_WINDOW_MS;
    return fresh && ['ENOENT', 'ENOTDIR'].includes(errorCode(err)) ? [] : [file];
  }
  const disk = textAt(file.path)?.replaceAll('\r\n', '\n');
  return disk === undefined ? [file] : [seenOn(disk, file)];
}

/** False when the steps of a file took each other back. */
export function isChanged({ status, added, removed, before, after }: TurnFile): boolean {
  return (
    status === 'A' ||
    added.length > 0 ||
    removed.length > 0 ||
    (before !== null && before !== after)
  );
}
