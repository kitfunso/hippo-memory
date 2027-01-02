// The markdown file of one note, written beside its store as a release before this one left it.
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { writeMarkdownMirror } from '../../src/store/sqlite/folder-files/mirrors.js';

export function writeNoteFile(root: string, entry: MemoryEntry): void {
  const db = openHippoDb(root);
  try {
    writeMarkdownMirror(db, root, entry);
  } finally {
    closeHippoDb(db);
  }
}
