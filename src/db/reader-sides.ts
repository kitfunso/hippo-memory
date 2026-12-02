import * as fs from 'node:fs';
import { isSqliteBusy } from './busy.js';
import { DatabaseSync, type DatabaseSyncLike } from './sqlite.js';

export function dropReaderSides(file: string, writableUri: string): void {
  const guard = new DatabaseSync(file, { readOnly: true });
  let cleaner: DatabaseSyncLike | undefined;
  let guarded = true;
  try {
    guard.exec('PRAGMA schema_version');
    cleaner = new DatabaseSync(writableUri);
    cleaner.exec('BEGIN IMMEDIATE');
    if (fs.statSync(`${file}-wal`, { throwIfNoEntry: false })?.size === 0) {
      guard.close();
      guarded = false;
    }
  } catch (err) {
    if (!isSqliteBusy(err)) throw err;
  } finally {
    cleaner?.close();
    if (guarded) guard.close();
  }
}
