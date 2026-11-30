import * as fs from 'node:fs';
import * as path from 'node:path';
import { HttpError } from '../../base/errors/http-errors.js';
import { hippoHomeDir } from '../../host/agent-homes.js';
import {
  findHippoStoreDir,
  isGlobalStoreRoot,
  isInitialized,
} from '../../host/project-identity.js';
import { realpathOrResolve } from '../../host/real-path.js';
import {
  listRegisteredWorkspaces,
  normalizeWorkspace,
  workspaceRegistryPath,
} from '../../host/workspace-registry.js';

export interface HookTarget {
  readonly root: string;
  readonly globalRoot: string;
}

interface ListedFolders {
  readonly stamp: string;
  readonly folders: ReadonlySet<string>;
}

const UNLISTED_STORE =
  'has a hippo store that workspaces.json does not list; run `hippo init` there to list it';

const listedByRegistry = new Map<string, ListedFolders>();

function registryStamp(registry: string): string {
  const stat = fs.statSync(registry, { throwIfNoEntry: false });
  return stat === undefined ? 'missing' : `${stat.mtimeMs}:${stat.size}`;
}

function listedFolders(globalRoot: string): ReadonlySet<string> {
  const registry = workspaceRegistryPath(globalRoot);
  const stamp = registryStamp(registry);
  const known = listedByRegistry.get(registry);
  if (known?.stamp === stamp) return known.folders;
  const folders = new Set(listRegisteredWorkspaces(globalRoot));
  listedByRegistry.set(registry, { stamp, folders });
  return folders;
}

function assertListed(storeDir: string, globalRoot: string): void {
  const folder = normalizeWorkspace(path.dirname(storeDir));
  if (listedFolders(globalRoot).has(folder)) return;
  throw new HttpError(409, `${realpathOrResolve(path.dirname(storeDir))} ${UNLISTED_STORE}`);
}

export function hookTarget(cwd: string): HookTarget | null {
  const globalRoot = hippoHomeDir();
  const found = findHippoStoreDir(cwd);
  if (found !== null && isInitialized(found) && !isGlobalStoreRoot(found)) {
    assertListed(found, globalRoot);
    return { root: found, globalRoot };
  }
  return isInitialized(globalRoot) ? { root: globalRoot, globalRoot } : null;
}
