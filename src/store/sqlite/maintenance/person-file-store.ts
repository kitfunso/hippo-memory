// What the text-file clean-up reads from hippo.db, and the writers it runs again after a delete.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PersonFileStore } from '../../../base/ports/store/person.js';
import { openFileReadOnly } from '../../../db/connect.js';
import { writeBestEffort } from '../../../db/held-writes.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { RECENT_MIRROR_EVENTS } from '../../rules/windows.js';
import { buildIndexFromDb, syncMirrorFiles, writeIndexMirror } from '../folder-files/mirrors.js';
import type { HandleOptions } from '../runtime/grant.js';
import { onHandle, openStore, storeFilesOf } from '../runtime/handles.js';
import type { StoreFiles } from '../runtime/open.js';
import { writeRecentSessionMirror } from '../sessions/session-mirrors.js';
import { listSessionEvents } from '../sessions/sessions.js';
import { readActiveTaskSnapshot } from '../sessions/task-snapshots.js';
import { ownScopeTouches } from '../../../base/scope/recall-scope.js';
import { holdsOneCompany, searchPerson } from './person.js';

function rowsOf(db: DatabaseSyncLike, tenantId: string) {
  // SAFETY: the SELECT names these three columns.
  const found = db
    .prepare('SELECT id, scope, tenant_id = ? AS own FROM memories')
    .all(tenantId) as Array<{ id: string; scope: string | null; own: number }>;
  const mine = found.filter((row) => row.own === 1);
  const idsOf = (rows: typeof found) => new Set(rows.map((row) => row.id));
  return {
    mine: idsOf(mine),
    personal: idsOf(mine.filter(({ scope }) => !!scope && !ownScopeTouches(null, scope))),
    others: idsOf(found.filter((row) => row.own === 0)),
    alone: holdsOneCompany(db, tenantId),
  };
}

function rewriteFrom(db: DatabaseSyncLike, files: StoreFiles, tenantId: string): void {
  const { hippoRoot } = files;
  syncMirrorFiles(files, db);
  if (fs.existsSync(path.join(hippoRoot, 'index.json'))) {
    writeIndexMirror(hippoRoot, buildIndexFromDb(db));
  }
  readActiveTaskSnapshot(db, files, tenantId);
  const [newest] = listSessionEvents(db, tenantId, { limit: 1 });
  const trail = newest
    ? listSessionEvents(db, tenantId, { session_id: newest.sessionId, limit: RECENT_MIRROR_EVENTS })
    : [];
  writeBestEffort('recent-session.md', () => writeRecentSessionMirror(hippoRoot, tenantId, trail));
}

/** The store's side of the text-file clean-up, for the hippo.db under `hippoRoot`. */
export function sqlitePersonFiles(
  hippoRoot: string,
  tenantId: string,
  opts: HandleOptions,
): PersonFileStore {
  const files = storeFilesOf(hippoRoot, opts);
  const on = <T>(fn: (db: DatabaseSyncLike) => T): T =>
    onHandle(hippoRoot, fn, (root) => openStore(root, files.opens));
  const hasStore = () => fs.existsSync(path.join(hippoRoot, 'hippo.db'));
  return {
    rows: () => (hasStore() ? on((db) => rowsOf(db, tenantId)) : null),
    rewrite() {
      if (hasStore()) on((db) => rewriteFrom(db, files, tenantId));
    },
    backup(file, names) {
      const db = openFileReadOnly(file);
      try {
        const holds = searchPerson(db, tenantId, { names, ids: [] }).hits.length > 0;
        return { holds, alone: holdsOneCompany(db, tenantId) };
      } finally {
        db.close();
      }
    },
  };
}
