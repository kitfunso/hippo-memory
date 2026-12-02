import * as fs from 'node:fs';
import * as path from 'node:path';
import { HttpError } from '../../base/errors/http-errors.js';
import { errorMessage } from '../../base/util/log.js';
import { HIPPO_DIR } from '../../base/util/agent-homes.js';
import { findHippoStoreDir, isInitialized } from '../../host/project-identity.js';
import { realpathOrResolve } from '../../host/real-path.js';
import {
  type CorruptRegistry,
  listedWorkspaceEntries,
  normalizeWorkspace,
  workspaceRegistryPath,
} from '../../host/workspace-registry.js';

export interface HookTarget {
  readonly root: string;
  readonly globalRoot: string;
}

interface ListedFolders {
  readonly stamp: string;
  readonly entries: readonly string[];
  readonly byFolder: ReadonlyMap<string, readonly string[]>;
}

const UNLISTED_STORE =
  'has a hippo store that workspaces.json does not list; run `hippo init` there to list it';

const listedByRegistry = new Map<string, ListedFolders>();

const SEALED_CORRUPT =
  'is not a workspace registry; a read-only prompt leaves it as it is, and the next normal prompt sets it aside';

const refuseCorrupt: CorruptRegistry = (registryPath, err) => {
  throw new HttpError(409, `${registryPath} ${SEALED_CORRUPT}: ${errorMessage(err)}`);
};

function registryStamp(registry: string): string {
  const stat = fs.statSync(registry, { throwIfNoEntry: false });
  return stat === undefined ? 'missing' : `${stat.mtimeMs}:${stat.size}`;
}

function byFolderOf(entries: readonly string[]): ReadonlyMap<string, readonly string[]> {
  const byFolder = new Map<string, string[]>();
  for (const entry of entries) {
    const folder = normalizeWorkspace(entry);
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), entry]);
  }
  return byFolder;
}

function isListed(folder: string, globalRoot: string, sealed: boolean): boolean {
  const registry = workspaceRegistryPath(globalRoot);
  const stamp = registryStamp(registry);
  const known = listedByRegistry.get(registry);
  const fresh = known?.stamp === stamp ? known : undefined;
  const named = fresh?.byFolder.get(folder) ?? [];
  if (named.some((entry) => normalizeWorkspace(entry) === folder)) return true;
  const entries =
    fresh?.entries ??
    (sealed
      ? listedWorkspaceEntries(globalRoot, refuseCorrupt)
      : listedWorkspaceEntries(globalRoot));
  const byFolder = byFolderOf(entries);
  listedByRegistry.set(registry, { stamp, entries, byFolder });
  return byFolder.has(folder);
}

function listedStore(storeDir: string, globalRoot: string, sealed: boolean): string {
  const real = realpathOrResolve(storeDir);
  const folder = path.dirname(real);
  if (
    path.basename(real) === HIPPO_DIR &&
    isListed(normalizeWorkspace(folder), globalRoot, sealed)
  ) {
    return real;
  }
  throw new HttpError(409, `${folder} ${UNLISTED_STORE}`);
}

const OTHER_FOLDER =
  'only a server on the global store answers a prompt from another folder; this server serves';

function servedProject(project: string | null, servedDir: string, globalRoot: string): HookTarget {
  if (project !== null && realpathOrResolve(project) === servedDir) {
    return { root: servedDir, globalRoot };
  }
  throw new HttpError(403, `${OTHER_FOLDER} ${servedDir}`);
}

export function hookTarget(
  cwd: string,
  servedDir: string,
  globalRoot: string,
  sealed: boolean,
): HookTarget | null {
  const found = findHippoStoreDir(cwd);
  const project =
    found !== null && isInitialized(found) && realpathOrResolve(found) !== globalRoot
      ? found
      : null;
  if (servedDir !== globalRoot) return servedProject(project, servedDir, globalRoot);
  if (project !== null) return { root: listedStore(project, globalRoot, sealed), globalRoot };
  return isInitialized(globalRoot) ? { root: globalRoot, globalRoot } : null;
}
