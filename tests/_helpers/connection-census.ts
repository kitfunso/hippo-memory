import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { filesUnder, isSourceFile, ROOT } from '../../scripts/invariants/lib.mjs';

export const CONNECTION_SITES: ReadonlyMap<string, number> = new Map([
  ['src/db/connect.ts', 4],
  ['src/db/continuity-tables.ts', 1],
  ['src/db/grant.ts', 1],
  ['src/db/open.ts', 1],
  ['src/db/wal-checkpointer.ts', 1],
  ['src/host/file-lock.ts', 2],
]);

const SWITCH =
  /ignore_check_constraints|writable_schema|defer_foreign_keys|legacy_alter_table|enableForeignKeyConstraints|foreign_keys\s*(?:=|\()\s*['"]?(?:off|0|false|no)\b/i;

let sources: ReadonlyMap<string, string> | undefined;

function sourceFiles(): ReadonlyMap<string, string> {
  if (sources === undefined) {
    // SAFETY: filesUnder returns repo-relative paths of the files it keeps.
    const files = filesUnder('src', isSourceFile) as string[];
    sources = new Map(files.map((file) => [file, readFileSync(join(ROOT, file), 'utf8')]));
  }
  return sources;
}

export function connectionSites(): Map<string, number> {
  const sites = new Map<string, number>();
  for (const [file, text] of sourceFiles()) {
    const count = text.match(/new DatabaseSync\(/g)?.length ?? 0;
    if (count > 0) sites.set(file, count);
  }
  return sites;
}

export function switchesIn(file: string, text: string): string[] {
  const lines = text.split('\n');
  return [...text.matchAll(new RegExp(SWITCH.source, 'gi'))].map((match) => {
    const line = text.slice(0, match.index).split('\n').length;
    return `${file}:${line}: ${lines[line - 1]!.trim()}`;
  });
}

export function constraintSwitches(): string[] {
  return [...sourceFiles()].flatMap(([file, text]) => switchesIn(file, text));
}

export function statementsIn(file: string): string[] {
  const text = sourceFiles().get(file) ?? '';
  return [...text.matchAll(/\.(?:exec|prepare)\(\s*'([^']*)'/g)].map((match) => match[1]!);
}
