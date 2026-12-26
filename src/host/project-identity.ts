// Resolves a folder's project by walking the disk for its markers, and finds hippo's stores; the
// types and the matching rules live in src/base/scope/project-identity.ts. Each call walks: a root
// that walks often holds a Host (host.ts).
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  ProjectIdentity,
  ResolveProjectIdentityOptions,
} from '../base/scope/project-identity.js';
import { errorFields, errorMessage, log } from '../base/util/log.js';
import { ignoringCodes, PATH_UNREADABLE } from '../base/util/expected-errors.js';
import { namesProjectsByRemote } from './config-file.js';
import { originRemoteId, projectFileId, readGitFilePointer } from './project-remote.js';
import { realpathOfNearest, realpathOrResolve } from './real-path.js';
import { hippoHomeDir } from './agent-homes.js';
import { HIPPO_DIR } from '../base/util/agent-homes.js';

const MAX_WALK_DEPTH = 64;

/** Whether the global store's config names projects by their origin remote. Only the global
 * store's: a per-store switch would stamp one checkout two ways. */
export type RemoteRule = () => boolean;

const globalRemoteRule: RemoteRule = () => namesProjectsByRemote(hippoHomeDir());

/** The id a root names itself by plus every rung that resolves; only the root's own `.git` is
 * read, so a store nested in another checkout keeps its folder name. */
function namesAt(
  root: string,
  legacyName: string,
  remoteOn: RemoteRule,
): Pick<ProjectIdentity, 'name' | 'aliases'> {
  const fileId = projectFileId(root);
  const remoteId = originRemoteId(root);
  const name = fileId ?? (remoteOn() ? remoteId : null) ?? legacyName;
  const aliases = [...new Set([fileId, remoteId, legacyName])].filter(
    (n): n is string => n !== null && n !== name,
  );
  return aliases.length > 0 ? { name, aliases } : { name };
}

/** Compare two resolved paths, case-insensitively on Windows. */
function samePath(a: string, b: string): boolean {
  if (process.platform === 'win32') return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

function isUnder(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  const under = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  if (under) return true;
  if (process.platform === 'win32') {
    const relLower = path.relative(parent.toLowerCase(), child.toLowerCase());
    return relLower === '' || (!relLower.startsWith('..') && !path.isAbsolute(relLower));
  }
  return false;
}

/** A `.hippo` marker must be a DIRECTORY (a store), so a stray file named `.hippo` cannot make its parent a project;
 *  `.git` stays existsSync because worktrees use a `.git` FILE. */
function isDirectoryAt(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch (err) {
    // Most folders on the walk up hold no marker, so a failed stat is the normal answer.
    log.debug(`project identity: no marker at ${p}: ${errorMessage(err)}`, errorFields(err));
    return false;
  }
}

/** Resolves the project identity for a working directory (default process.cwd()), walking the
 * disk on each call. */
export function resolveProjectIdentity(
  cwd?: string,
  opts?: ResolveProjectIdentityOptions,
): ProjectIdentity {
  return walkIdentity(path.resolve(cwd ?? process.cwd()), opts, globalRemoteRule).identity;
}

/** One walk's answer; `rooted` is false where no root made the remote rule count, so a cached
 * answer outlives it. */
export interface IdentityWalk {
  readonly identity: ProjectIdentity;
  readonly rooted: boolean;
}

/** One walk from `start`. */
export function walkIdentity(
  start: string,
  opts: ResolveProjectIdentityOptions | undefined,
  remoteOn: RemoteRule,
): IdentityWalk {
  const home = realpathOrResolve(opts?.homeDir ?? os.homedir());
  const stops = climbStops(opts?.stopDir);
  const real = realpathOrResolve(start);
  const { hippoRoot, gitRoot, reachedHome } = walkProjectMarkers(real, home, stops);
  const root = hippoRoot ?? gitRoot;
  if (root !== null) {
    const legacyName =
      (hippoRoot === null ? linkedWorktreeRepoName(root, home) : null) ??
      path.basename(root).toLowerCase();
    return {
      identity: { root, ...namesAt(root, legacyName, remoteOn), legacyName, isHome: false },
      rooted: true,
    };
  }
  if (reachedHome || isUnder(real, home)) {
    return { identity: { root: home, name: '', legacyName: '', isHome: true }, rooted: false };
  }
  // No markers anywhere: not a project. Empty name keeps these memories user-global rather than
  // fabricating an origin from a basename.
  return { identity: { root: real, name: '', legacyName: '', isHome: false }, rooted: false };
}

/** A linked worktree's main checkout (the bare git dir, or the folder of `repo/.bare`) and the
 * links that name it; null for any other checkout. */
function mainCheckoutOf(
  gitRoot: string,
  home: string,
): { repo: string; linkDir: string; commonDir: string } | null {
  const marker = path.join(gitRoot, '.git');
  if (!fs.existsSync(marker) || isDirectoryAt(marker)) return null;
  // An unreadable link is still a checkout, named after its own folder.
  const dirs = ignoringCodes(PATH_UNREADABLE, () =>
    readGitFilePointer(gitRoot, fs.readFileSync(marker, 'utf8')),
  );
  if (dirs?.commonDir == null) return null; // no git dir, or a submodule's or a separate git dir's own checkout
  const common = realpathOrResolve(dirs.commonDir);
  const repo = ['.git', '.bare'].includes(path.basename(common)) ? path.dirname(common) : common;
  if (samePath(repo, home)) return null; // a dotfiles repo at home must not make its worktrees user-global
  return { repo, linkDir: dirs.linkDir, commonDir: common };
}

/** The repo name a linked worktree shares with its main checkout, so one repo is one project. */
function linkedWorktreeRepoName(gitRoot: string, home: string): string | null {
  const main = mainCheckoutOf(gitRoot, home);
  if (main === null) return null;
  return (
    path
      .basename(main.repo)
      .replace(/\.git$/i, '')
      .toLowerCase() || null
  );
}

/** git files a worktree's link under `<commondir>/worktrees/`, naming that worktree's `.git`; a
 * copied or shipped `.git` file fails this, so it cannot read another repo's notes. */
function linksBack(gitRoot: string, linkDir: string, commonDir: string): boolean {
  const holder = path.dirname(realpathOrResolve(linkDir));
  if (!isSameFolder(holder, path.join(commonDir, 'worktrees'))) return false;
  const back = ignoringCodes(PATH_UNREADABLE, () =>
    fs.readFileSync(path.join(linkDir, 'gitdir'), 'utf8').trim(),
  );
  return (
    back !== undefined && isSameFolder(path.resolve(linkDir, back), path.join(gitRoot, '.git'))
  );
}

/** The account's own home, which HOME and USERPROFILE cannot move; null for a user with no account entry. */
function accountHome(): string | null {
  try {
    return os.userInfo().homedir || null;
  } catch (err) {
    log.debug(`project identity: no account home: ${errorMessage(err)}`, errorFields(err));
    return null;
  }
}

/** Dirs that end the climb unchecked. The account's home is one, so a run that moved HOME but works
 * under the real home cannot take the real global store for a project's. */
function climbStops(stopDir: string | undefined): string[] {
  return [os.tmpdir(), accountHome(), stopDir].flatMap((dir) =>
    dir ? [realpathOrResolve(dir)] : [],
  );
}

interface MarkerWalk {
  hippoRoot: string | null;
  gitRoot: string | null;
  reachedHome: boolean;
}

/** Climb from start toward the root; home (never a project) and every stop dir end the walk
 * unchecked. */
function walkProjectMarkers(
  start: string,
  home: string,
  stopDirs: readonly string[],
  wantGit = true,
): MarkerWalk {
  let hippoRoot: string | null = null;
  let gitRoot: string | null = null;
  let reachedHome = false;

  let dir = start;
  for (let depth = 0; depth < MAX_WALK_DEPTH; depth++) {
    if (samePath(dir, home)) {
      reachedHome = true;
      break;
    }
    if (stopDirs.some((stop) => samePath(dir, stop))) break;
    if (hippoRoot === null && isDirectoryAt(path.join(dir, HIPPO_DIR))) {
      hippoRoot = dir;
      if (!wantGit) break;
    }
    if (wantGit && gitRoot === null && fs.existsSync(path.join(dir, '.git'))) {
      gitRoot = dir;
    }
    const parent = path.dirname(dir);
    if (samePath(parent, dir)) break; // filesystem root
    dir = parent;
  }
  return { hippoRoot, gitRoot, reachedHome };
}

/** Nearest ancestor `.hippo` below home and the temp root (never projects; on Windows the temp root sits inside home).
 *  Everything is realpath'd so a symlinked temp root or cwd still matches its bound. A linked
 *  worktree with none reads its main checkout's. */
export function findHippoStoreDir(
  cwd?: string,
  opts?: ResolveProjectIdentityOptions,
): string | null {
  const home = realpathOrResolve(opts?.homeDir ?? os.homedir());
  const stops = climbStops(opts?.stopDir);
  const start = realpathOrResolve(cwd ?? process.cwd());
  const holder =
    walkProjectMarkers(start, home, stops, false).hippoRoot ??
    mainCheckoutStoreRoot(start, home, stops);
  return holder === null ? null : path.join(holder, HIPPO_DIR);
}

/** For a linked worktree with no store: the folder whose store its main checkout reads. */
function mainCheckoutStoreRoot(
  start: string,
  home: string,
  stops: readonly string[],
): string | null {
  const { gitRoot } = walkProjectMarkers(start, home, stops);
  const main = gitRoot === null ? null : mainCheckoutOf(gitRoot, home);
  if (gitRoot === null || main === null) return null;
  if (!linksBack(gitRoot, main.linkDir, main.commonDir)) return null;
  return walkProjectMarkers(realpathOrResolve(main.repo), home, stops, false).hippoRoot;
}

/** Nearest ancestor store like git; the strict join is the fallback so `hippo init` still
 * creates `<cwd>/.hippo`. In the global store's own folder it is that store, which no walk finds
 * once HIPPO_HOME moved it. */
export function getHippoRoot(
  cwd: string = process.cwd(),
  opts?: ResolveProjectIdentityOptions,
): string {
  const here = realpathOrResolve(cwd);
  const own = path.join(here, HIPPO_DIR);
  if (isInitialized(here) && isGlobalStoreRoot(here) && !isDirectoryAt(own)) return here;
  return findHippoStoreDir(cwd, opts) ?? own;
}

export function isInitialized(hippoRoot: string): boolean {
  // autoInstallHooks / setupDailySchedule can create a bare .hippo with no hippo.db; counting that
  // as initialized makes `hippo init` skip initStore, so only hippo.db counts.
  return fs.existsSync(path.join(hippoRoot, 'hippo.db'));
}

/** True when `p` IS the global store root, so a global store whose parent chain contains
 * `.git`/`.hippo` (git-managed HIPPO_HOME) still backfills as user-global ('') instead of being
 * stamped with the surrounding repo's name, which would hide the global corpus from every
 * project. */
export function isGlobalStoreRoot(p: string): boolean {
  return isSameFolder(p, hippoHomeDir());
}

/** True when both paths name one folder, whatever their letter case (Windows), slashes or links. */
export function isSameFolder(a: string, b: string): boolean {
  return samePath(realpathOfNearest(a), realpathOfNearest(b));
}

/** Parses a memory's origin from its provenance `source`: `shared:<project>:<ts>` and
 * `promoted:<localRoot>` name the owning project; the home dir basename maps to ''
 * (user-global). Returns null without origin evidence. Pure string logic, since recorded paths
 * may no longer exist. */
export function originFromSource(
  source: string | null | undefined,
  homeName?: string,
): string | null {
  if (!source) return null;
  const home = (homeName ?? path.basename(os.homedir())).toLowerCase();
  const shared = /^shared:([^:]+):/.exec(source);
  if (shared) {
    const name = shared[1].toLowerCase();
    return name === home ? '' : name;
  }
  if (source.startsWith('promoted:')) {
    const promotedPath = source.slice('promoted:'.length).trim();
    if (!promotedPath) return null;
    const name = path.basename(path.resolve(promotedPath, '..')).toLowerCase();
    if (!name) return null;
    return name === home ? '' : name;
  }
  return null;
}
