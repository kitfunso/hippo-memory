// hippo.db's FolderFiles group: creating its files, and the facts about its folder that rows and
// labels record.
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { realpathOrResolve } from '../../../host/real-path.js';
import { blockHash } from '../../../base/util/token-text.js';
import { RejectedValueError } from '../../../base/errors/api-errors.js';
import type { MemoryEntry } from '../../../base/memory/entry.js';
import { homeProjectNames } from '../../../base/scope/project-identity.js';
import type { FolderFiles, StoreHome } from '../../../base/ports/store/folder-files.js';
import type { DatabaseSyncLike } from '../../../db/index.js';
import { stampOriginProjectForImport } from '../entries/entry-row.js';
import { forgottenAmong } from '../review/forgotten.js';
import { checkRejectionGuard } from '../review/rejection.js';
import { importNewFiles, unreadFiles, type Handles, type StoreFiles } from '../runtime/open.js';
import { openStore } from '../runtime/handles.js';
import { answered } from '../runtime/bound.js';
import { deferDueMirrors } from './due-mirrors.js';
import { closeChats } from './open-chats.js';

function homeOf({ host, hippoRoot }: StoreFiles): StoreHome {
  const exists = existsSync(hippoRoot);
  const folder = path.dirname(path.resolve(hippoRoot));
  return {
    folder: hippoRoot,
    folderName: path.basename(path.resolve(hippoRoot, '..')),
    project: exists ? host.projectIdentity(folder) : host.projectIdentityNow(folder),
    shared: host.isSharedStore(hippoRoot),
    exists,
    hash: blockHash(realpathOrResolve(hippoRoot)),
  };
}

function isRejected(db: DatabaseSyncLike, row: MemoryEntry): boolean {
  const { tenantId, id: entryId, content, leadIn } = row;
  try {
    checkRejectionGuard(db, { tenantId, entryId, content, leadIn });
    return false;
  } catch (err) {
    if (err instanceof RejectedValueError) return true;
    throw err;
  }
}

/** Drops each entry that holds words a person deleted or rejected here, asked as the import stamps
 * it. A rejected one goes here, so the import's guard logs nothing at every start. */
function unsaidHere(db: DatabaseSyncLike, files: StoreFiles) {
  const { host, hippoRoot } = files;
  return (entries: MemoryEntry[]): MemoryEntry[] => {
    const projectNames = homeProjectNames(homeOf(files));
    return entries.filter((entry) => {
      const row = stampOriginProjectForImport(host, hippoRoot, entry);
      // A delete here marked this store's names, and the file may name another project or none.
      const names = row.originProject ? [...projectNames, row.originProject] : projectNames;
      const asked = { row: { ...row, originProject: null }, projectNames: names };
      const [forgotten] = forgottenAmong(db, row.tenantId, [asked]);
      return !forgotten && !isRejected(db, row);
    });
  };
}

export function sqliteFolderFiles({ on, files }: Handles): FolderFiles {
  return {
    ensure: () => answered(() => on(() => undefined, openStore)),
    unread: () => answered(() => on(unreadFiles)),
    importNew: (names, options) =>
      answered(() =>
        on((db, at) => {
          const keep = options?.said === 'elsewhere' ? unsaidHere(db, at) : undefined;
          return importNewFiles(db, at, names, keep);
        }, openStore),
      ),
    endChat: (sessionId) =>
      answered(() =>
        on((db, at) => {
          if (closeChats(db, sessionId)) deferDueMirrors(at);
        }, openStore),
      ),
    home: () => answered(() => homeOf(files)),
  };
}
