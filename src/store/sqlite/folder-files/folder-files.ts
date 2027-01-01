// hippo.db's FolderFiles group: creating its files, and the facts about its folder that rows and
// labels record.
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { realpathOrResolve } from '../../../host/real-path.js';
import { blockHash } from '../../../base/util/token-text.js';
import type { FolderFiles, StoreHome } from '../../../base/ports/store/folder-files.js';
import { importNewFiles, type Handles, type StoreFiles } from '../runtime/open.js';
import { openStore } from '../runtime/handles.js';
import { answered } from '../runtime/bound.js';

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

export function sqliteFolderFiles({ on, files }: Handles): FolderFiles {
  return {
    ensure: () => answered(() => on(() => undefined, openStore)),
    importNew: (names, from) =>
      answered(() => on((db, at) => importNewFiles(db, at, names, from), openStore)),
    home: () => answered(() => homeOf(files)),
  };
}
