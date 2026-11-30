import * as fs from 'node:fs';
import * as path from 'node:path';
import { HttpError } from '../../base/errors/http-errors.js';
import { HIPPO_DIR } from '../../base/util/agent-homes.js';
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

function listedStore(storeDir: string, globalRoot: string): string {
  const real = realpathOrResolve(storeDir);
  const folder = path.dirname(real);
  const listed =
    path.basename(real) === HIPPO_DIR && listedFolders(globalRoot).has(normalizeWorkspace(folder));
  if (listed) return real;
  throw new HttpError(409, `${folder} ${UNLISTED_STORE}`);
}

const OTHER_FOLDER =
  'only a server on the global store answers a prompt from another folder; this server serves';

function sameFolder(a: string, b: string): boolean {
  return normalizeWorkspace(realpathOrResolve(a)) === normalizeWorkspace(realpathOrResolve(b));
}

function servedProject(project: string | null, servedRoot: string, globalRoot: string): HookTarget {
  if (project !== null && sameFolder(project, servedRoot)) {
    return { root: realpathOrResolve(servedRoot), globalRoot };
  }
  throw new HttpError(403, `${OTHER_FOLDER} ${servedRoot}`);
}

export function hookTarget(cwd: string, servedRoot: string): HookTarget | null {
  const globalRoot = hippoHomeDir();
  const found = findHippoStoreDir(cwd);
  const project =
    found !== null && isInitialized(found) && !isGlobalStoreRoot(found) ? found : null;
  if (!isGlobalStoreRoot(servedRoot)) return servedProject(project, servedRoot, globalRoot);
  if (project !== null) return { root: listedStore(project, globalRoot), globalRoot };
  return isInitialized(globalRoot) ? { root: globalRoot, globalRoot } : null;
}
