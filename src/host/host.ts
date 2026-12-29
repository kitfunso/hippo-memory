// The process facts a composition root keeps for its life, in one object it builds and passes down:
// project walks and shared-store flags. Nothing here is module state, so two roots in one process
// never share an answer.
import * as path from 'node:path';
import type { ProjectIdentity } from '../base/scope/project-identity.js';
import { configReader, sharedStoreCheck } from './config-file.js';
import { walkIdentity, type GlobalNaming } from './project-identity.js';
import { realpathOfNearest } from './real-path.js';
import { requireGlobalRoot } from './agent-homes.js';

export interface Host {
  /** The project `dir` belongs to; each path is walked once while the global remote rule stays
   * as it was. */
  readonly projectIdentity: (dir: string, storeDir?: string) => ProjectIdentity;
  readonly projectIdentityNow: (dir: string) => ProjectIdentity;
  /** The store's config marks it shared; once true, true for this host, so a broken edit cannot
   * turn it off. */
  readonly isSharedStore: (hippoRoot: string) => boolean;
  readonly globalRoot: () => string;
  readonly isGlobalRoot: (hippoRoot: string) => boolean;
}

// A walk costs milliseconds and a batch write stamps every row, so each path is walked once per
// host.
const IDENTITY_CACHE_MAX = 1_000;

/** A root's Host: a CLI command, a server, an MCP host or a store object each build one and drop
 * it with themselves. */
export function createHost(globalRoot: string): Host {
  requireGlobalRoot('createHost', globalRoot);
  const globalConfig = configReader();
  const globalReal = realpathOfNearest(globalRoot);
  const remoteOn = (): boolean => globalConfig(globalRoot).projectIdentity.remote;
  const naming: GlobalNaming = { byRemote: remoteOn, root: () => globalReal };
  const walks = new Map<
    string,
    { readonly identity: ProjectIdentity; readonly remote: boolean | null }
  >();
  return {
    projectIdentity: (dir, storeDir) => {
      const start = path.resolve(dir);
      const key = storeDir === undefined ? start : `${start}\0${path.resolve(storeDir)}`;
      const kept = walks.get(key);
      if (kept && (kept.remote === null || kept.remote === remoteOn())) return kept.identity;
      const { identity, rooted } = walkIdentity(start, undefined, naming);
      if (walks.size >= IDENTITY_CACHE_MAX) walks.delete(walks.keys().next().value!);
      walks.set(key, { identity, remote: rooted ? remoteOn() : null });
      return identity;
    },
    projectIdentityNow: (dir) => walkIdentity(path.resolve(dir), undefined, naming).identity,
    isSharedStore: sharedStoreCheck(),
    globalRoot: () => globalRoot,
    isGlobalRoot: (hippoRoot) => realpathOfNearest(hippoRoot) === globalReal,
  };
}

export function hostsByGlobal(): (globalRoot: string) => Host {
  const hosts = new Map<string, Host>();
  return (globalRoot) => {
    const real = realpathOfNearest(requireGlobalRoot('hostsByGlobal', globalRoot));
    const kept = hosts.get(real);
    if (kept !== undefined) return kept;
    const host = createHost(real);
    hosts.set(real, host);
    return host;
  };
}

export function hostOnRealPath(globalRoot: string): Host {
  return createHost(realpathOfNearest(requireGlobalRoot('hostOnRealPath', globalRoot)));
}

/** The origin for a write that names none: NULL on a shared store, whose folder is no caller's
 * project, else the folder's project. */
export function fallbackOrigin(host: Host, hippoRoot: string): string | null {
  return host.isSharedStore(hippoRoot)
    ? null
    : host.projectIdentity(path.dirname(path.resolve(hippoRoot))).name;
}
