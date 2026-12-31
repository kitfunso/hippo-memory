// Where a past Claude Code session ran, read from the transcripts on this machine.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { claudeConfigDir } from '../base/util/agent-homes.js';
import { claudeFolderName, cwdsIn } from '../base/util/claude-session.js';
import { ignoringCodes, PATH_UNREADABLE } from '../base/util/expected-errors.js';
import { processHomes } from './agent-homes.js';

/** Enough for the first and the last message that names a working folder. */
const SCAN_BYTES = 64 * 1024;

function scan(fd: number, at: number, bytes: number): string {
  const buf = Buffer.alloc(bytes);
  return buf.subarray(0, fs.readSync(fd, buf, 0, bytes, at)).toString('utf8');
}

/** The working folders at the start and at the end of a transcript. */
function cwdsOf(file: string): string[] {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const head = cwdsIn(scan(fd, 0, SCAN_BYTES));
    return size <= SCAN_BYTES
      ? head
      : [...head, ...cwdsIn(scan(fd, size - SCAN_BYTES, SCAN_BYTES))];
  } finally {
    fs.closeSync(fd);
  }
}

/** The working folders of each of `sessions` that Claude Code started in one of `roots` or below. */
export function claudeSessionCwds(
  roots: readonly string[],
  sessions: ReadonlySet<string>,
): ReadonlyMap<string, readonly string[]> {
  const { home, env } = processHomes();
  const projects = path.join(claudeConfigDir(home, env), 'projects');
  const list = (dir: string): string[] =>
    ignoringCodes(PATH_UNREADABLE, () => fs.readdirSync(dir)) ?? [];
  const found = new Map<string, readonly string[]>();
  // On Windows one folder comes in either case, and the folders read below decide anyway.
  const starts = roots.map((root) => claudeFolderName(root).toLowerCase());
  const below = (name: string): boolean => starts.some((s) => name.toLowerCase().startsWith(s));
  for (const folder of list(projects).filter(below)) {
    for (const file of list(path.join(projects, folder))) {
      const session = path.basename(file, '.jsonl');
      if (file === session || !sessions.has(session)) continue;
      const cwds = ignoringCodes(PATH_UNREADABLE, () => cwdsOf(path.join(projects, folder, file)));
      if (cwds) found.set(session, cwds);
    }
  }
  return found;
}
