// Resolves a folder's project by walking the disk for its markers, and finds hippo's stores; the
// types and the matching rules live in src/base/scope/project-identity.ts. Each call walks: a root
// that walks often holds a Host (host.ts).
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  isNamedByFolder,
  MAX_PROJECT_ALIASES,
  type ProjectIdentity,
  type ResolveProjectIdentityOptions,
} from '../base/scope/project-identity.js';
import { errorFields, errorMessage, log } from '../base/util/log.js';
import { ignoringCodes, PATH_UNREADABLE } from '../base/util/expected-errors.js';
import { namesProjectsByRemote } from './config-file.js';
import { folderNamesOf, rememberFolder, type MarkedFolder } from './folder-marker.js';
import {
  gitConfigPath,
  originRemoteId,
  projectFileId,
  readGitFilePointer,
} from './project-remote.js';
import { realpathOfNearest, realpathOrResolve } from './real-path.js';
import { hippoHomeDir } from './agent-homes.js';
import { HIPPO_DIR } from '../base/util/agent-homes.js';

const MAX_WALK_DEPTH = 64;

/** What the global store says of a project's names. */
export interface GlobalNaming {
  /** Whether its config names projects by their origin remote. Only the global store's: a per-store
   * switch would stamp one checkout two ways. */
  readonly byRemote: () => boolean;
  readonly root: () => string;
}

const globalNaming: GlobalNaming = {
  byRemote: () => namesProjectsByRemote(hippoHomeDir()),
  root: () => realpathOfNearest(hippoHomeDir()),
};

/** A root with the names its folder gives it. */
interface NamedRoot {
  readonly root: string;
  readonly legacyName: string;
  /** The folder's own names in the shared store; null where git's folder cannot be found. */
  readonly folder: MarkedFolder | null;
  /** It has a `.hippo` of its own, whose rows carry the plain folder name. */
  readonly ownStore: boolean;
}

/** The id a root names itself by plus every rung that resolves; only the root's own `.git` is
 * read, so a store nested in another checkout keeps its folder name. */
function namesAt(
  { root, legacyName, folder, ownStore }: NamedRoot,
  global: GlobalNaming,
): Pick<ProjectIdentity, 'name' | 'aliases' | 'sharedName' | 'holdsGlobalStore'> {
  const fileId = projectFileId(root);
  const remoteId = originRemoteId(root);
  const known = folder && folderNamesOf(folder);
  const holdsGlobalStore = isUnder(global.root(), root);
  const ownId = holdsGlobalStore ? undefined : known?.id;
  const sharedName = fileId === null && remoteId === null ? ownId : undefined;
  // Without a store of its own, every row it has is in the shared store.
  const folderName = ownStore ? legacyName : (sharedName ?? legacyName);
  const name = fileId ?? (global.byRemote() ? remoteId : null) ?? folderName;
  const earlier = known?.marked ? [known.id, ...known.names] : [];
  const all = [fileId, remoteId, sharedName, legacyName, ...earlier];
  const aliases = [...new Set(all)].filter((n): n is string => n != null && n !== name);
  return {
    name,
    ...(aliases.length > 0 && { aliases }),
    ...(sharedName !== undefined && { sharedName }),
    ...(holdsGlobalStore && { holdsGlobalStore }),
  };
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
  return walkIdentity(path.resolve(cwd ?? process.cwd()), opts, globalNaming).identity;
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
  global: GlobalNaming,
): IdentityWalk {
  const home = realpathOrResolve(opts?.homeDir ?? os.homedir());
  const stops = climbStops(opts?.stopDir);
  const real = realpathOrResolve(start);
  const { hippoRoot, gitRoot, idRoot, reachedHome } = walkProjectMarkers(real, home, stops);
  const root = hippoRoot ?? gitRoot ?? idRoot;
  if (root !== null) {
    const at = hippoRoot === null ? gitFolderNamed(root, home) : storeFolderNamed(root);
    const names = namesAt({ root, ...at }, global);
    const today = { root, ...names, legacyName: at.legacyName, isHome: false };
    const main = mainCheckoutHippoRoot(real, gitRoot, home, stops);
    if (main === null || gitRoot === null) return { identity: today, rooted: true };
    return { identity: joinedIdentity(main, today, gitRoot, global), rooted: true };
  }
  if (reachedHome || isUnder(real, home)) {
    return { identity: { root: home, name: '', legacyName: '', isHome: true }, rooted: false };
  }
  // No markers anywhere: not a project. Empty name keeps these memories user-global rather than
  // fabricating an origin from a basename.
  return { identity: { root: real, name: '', legacyName: '', isHome: false }, rooted: false };
}

interface MainCheckout {
  readonly repo: string;
  readonly linkDir: string;
  readonly commonDir: string;
}

/** The main checkout of a linked worktree (`repo.git` or `repo/.bare` for a bare repo); null for
 * any other checkout. Throws when the `.git` file cannot be read or leads nowhere. */
function mainCheckoutOf(gitRoot: string, home: string): MainCheckout | null {
  const marker = path.join(gitRoot, '.git');
  if (!fs.existsSync(marker) || isDirectoryAt(marker)) return null;
  const dirs = readGitFilePointer(gitRoot, fs.readFileSync(marker, 'utf8'));
  if (dirs === null || (dirs.commonDir === null && !fs.existsSync(dirs.linkDir))) {
    throw Object.assign(new Error('a .git file names no git folder'), { code: 'ENOENT' });
  }
  if (dirs.commonDir === null) return null; // a submodule's or a separate git dir's own checkout
  const common = realpathOrResolve(dirs.commonDir);
  const repo = ['.git', '.bare'].includes(path.basename(common)) ? path.dirname(common) : common;
  // A dotfiles repo at home must not claim its worktrees.
  return samePath(repo, home) ? null : { repo, linkDir: dirs.linkDir, commonDir: common };
}

/** Git files a worktree's link under `<commondir>/worktrees/`, and the link names that worktree. */
function linksBack(gitRoot: string, { linkDir, commonDir }: MainCheckout): boolean {
  const holder = path.dirname(realpathOrResolve(linkDir));
  if (!isSameFolder(holder, path.join(commonDir, 'worktrees'))) return false;
  const back = ignoringCodes(PATH_UNREADABLE, () =>
    fs.readFileSync(path.join(linkDir, 'gitdir'), 'utf8').trim(),
  );
  // Folders, not the `.git` files: a `.git` symlinked to a worktree's file is another folder.
  return back !== undefined && isSameFolder(path.dirname(path.resolve(linkDir, back)), gitRoot);
}

/** A linked worktree's main checkout with a `.git` folder, which submodules and bare repos lack. A
 * copied `.git` file gives null, so it cannot read another repo's notes. */
export function sharedCheckoutOf(
  gitRoot: string,
  home: string = realpathOrResolve(os.homedir()),
): string | null {
  const main = ignoringCodes(PATH_UNREADABLE, () => mainCheckoutOf(gitRoot, home)) ?? null;
  if (main === null || !isDirectoryAt(path.join(main.repo, '.git'))) return null;
  return linksBack(gitRoot, main) ? main.repo : null;
}

function hasDatabaseUpTo(start: string, top: string): boolean {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (isInitialized(path.join(dir, HIPPO_DIR))) return true;
    if (samePath(dir, top) || samePath(path.dirname(dir), dir)) return false;
  }
}

/** Where a linked worktree takes its `.hippo` from, so a project has one store; null if nowhere. */
function mainCheckoutHippoRoot(
  start: string,
  gitRoot: string | null,
  home: string,
  stops: readonly string[],
): string | null {
  if (gitRoot === null) return null;
  const main = sharedCheckoutOf(gitRoot, home);
  if (main === null || hasDatabaseUpTo(start, gitRoot)) return null;
  const twin = realpathOrResolve(path.join(main, path.relative(gitRoot, start)));
  const found = walkProjectMarkers(twin, home, stops);
  // A twin in another git root is a submodule's folder, whose store is not the worktree's.
  if (found.gitRoot === null || !samePath(found.gitRoot, main)) return null;
  return found.hippoRoot !== null && isUnder(found.hippoRoot, main) ? found.hippoRoot : null;
}

/** The main checkout's identity, plus the worktree's names so notes saved under them still show. */
function joinedIdentity(
  main: string,
  today: ProjectIdentity,
  gitRoot: string,
  global: GlobalNaming,
): ProjectIdentity {
  const at = storeFolderNamed(main);
  const names = namesAt({ root: main, ...at }, global);
  const identity = { root: main, ...names, legacyName: at.legacyName, isHome: false };
  // A worktree below another project's store has that project's names today, not its own.
  if (!isUnder(today.root, gitRoot)) return identity;
  const all = [...(names.aliases ?? []), today.name, ...(today.aliases ?? [])];
  const aliases = [...new Set(all)].filter((n) => n !== '' && n !== names.name);
  if (aliases.length === 0) return identity;
  return { ...identity, aliases: aliases.slice(0, MAX_PROJECT_ALIASES) };
}

type FolderNamed = Omit<NamedRoot, 'root'>;

function storeFolderNamed(root: string): FolderNamed {
  const legacyName = path.basename(root).toLowerCase();
  const git = path.join(root, '.git');
  // A linked worktree with a store is a project of its own, and its `.git` is a file.
  const orIn = isDirectoryAt(git) ? realpathOrResolve(git) : null;
  const folder = { dir: path.join(root, HIPPO_DIR), orIn, root, name: legacyName };
  return { legacyName, folder, ownStore: true };
}

/** A checkout with no store. A linked worktree goes by its main checkout, so one repo is one
 * project. */
function gitFolderNamed(gitRoot: string, home: string): FolderNamed {
  // An unreadable link is still a checkout, named after its own folder.
  const repo = ignoringCodes(PATH_UNREADABLE, () => mainCheckoutOf(gitRoot, home))?.repo ?? null;
  const repoName = repo && path.basename(repo).replace(/\.git$/i, '');
  const legacyName = (repoName || path.basename(gitRoot)).toLowerCase();
  const config = gitConfigPath(gitRoot);
  const root = (repoName && repo) || gitRoot;
  const folder = config && {
    dir: realpathOrResolve(path.dirname(config)),
    orIn: path.join(root, HIPPO_DIR),
    root,
    name: legacyName,
  };
  return { legacyName, folder: folder || null, ownStore: false };
}

/** Keeps the id and the name of the folder that holds `cwd`, so a rename or a move keeps its notes.
 * Only a folder that nothing else names needs it, or one whose plain name the global store in it holds. */
export function rememberProjectFolder(cwd: string): void {
  const home = realpathOrResolve(os.homedir());
  const { identity } = walkIdentity(path.resolve(cwd), undefined, globalNaming);
  if (!isNamedByFolder(identity) && !identity.holdsGlobalStore) return;
  const own = isDirectoryAt(path.join(identity.root, HIPPO_DIR));
  const { folder } = own ? storeFolderNamed(identity.root) : gitFolderNamed(identity.root, home);
  if (folder !== null) rememberFolder(folder);
}

/** `rememberProjectFolder` for the project a store sits in; the global store may have any name. */
export function rememberStoreFolder(hippoRoot: string, isGlobal: boolean): void {
  if (isGlobal || path.basename(hippoRoot) === HIPPO_DIR) {
    rememberProjectFolder(path.dirname(hippoRoot));
  }
}

/** The store that `cwd` would have in the main checkout, when it is in a linked worktree, else null.
 * Throws when the worktree's link cannot be followed, so the caller never takes that for "no store". */
export function mainCheckoutStoreDir(cwd: string): string | null {
  const home = realpathOrResolve(os.homedir());
  const here = realpathOrResolve(cwd);
  const { gitRoot } = walkProjectMarkers(here, home, climbStops(undefined));
  if (gitRoot === null) return null;
  const main = mainCheckoutOf(gitRoot, home);
  if (main === null) {
    // A submodule of a linked worktree has its own git root, so the search goes on above it.
    const above = path.dirname(gitRoot);
    return above === gitRoot ? null : mainCheckoutStoreDir(above);
  }
  return findHippoStoreDir(path.join(main.repo, path.relative(gitRoot, here)));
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
  /** The nearest folder that a `.hippo-project.json` names, which needs no store and no git. */
  idRoot: string | null;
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
  let idRoot: string | null = null;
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
    const isFound = hippoRoot !== null || gitRoot !== null || idRoot !== null;
    if (wantGit && !isFound && projectFileId(dir) !== null) idRoot = dir;
    const parent = path.dirname(dir);
    if (samePath(parent, dir)) break; // filesystem root
    dir = parent;
  }
  return { hippoRoot, gitRoot, idRoot, reachedHome };
}

/** Nearest ancestor `.hippo` below home and the temp root (never projects; on Windows the temp root sits inside home).
 *  Everything is realpath'd so a symlinked temp root or cwd still matches its bound.
 *  A linked worktree's own `.hippo` counts here, for readers of its own settings. */
export function nearestHippoDir(cwd?: string, opts?: ResolveProjectIdentityOptions): string | null {
  const home = realpathOrResolve(opts?.homeDir ?? os.homedir());
  const stops = climbStops(opts?.stopDir);
  const start = realpathOrResolve(cwd ?? process.cwd());
  const { hippoRoot } = walkProjectMarkers(start, home, stops, false);
  return hippoRoot === null ? null : path.join(hippoRoot, HIPPO_DIR);
}

/** `nearestHippoDir`, but a linked worktree with no database takes its main checkout's store. */
export function findHippoStoreDir(
  cwd?: string,
  opts?: ResolveProjectIdentityOptions,
): string | null {
  const home = realpathOrResolve(opts?.homeDir ?? os.homedir());
  const stops = climbStops(opts?.stopDir);
  const start = realpathOrResolve(cwd ?? process.cwd());
  const { hippoRoot, gitRoot } = walkProjectMarkers(start, home, stops);
  const root = mainCheckoutHippoRoot(start, gitRoot, home, stops) ?? hippoRoot;
  return root === null ? null : path.join(root, HIPPO_DIR);
}

/** Whether `store` is the main checkout's `.hippo` for the very folder `cwd` of its worktree. */
export function isTwinStore(cwd: string, store: string): boolean {
  const home = realpathOrResolve(os.homedir());
  const { gitRoot } = walkProjectMarkers(cwd, home, climbStops(undefined));
  if (gitRoot === null) return false;
  const main = sharedCheckoutOf(gitRoot, home);
  if (main === null) return false;
  const twin = realpathOrResolve(path.join(main, path.relative(gitRoot, cwd)));
  return samePath(store, path.join(twin, HIPPO_DIR));
}

/** The folder of a linked worktree that stands for the folder of `store`, for a chat in `cwd`
 * that takes that store from the main checkout; else null. */
export function worktreeFolderFor(cwd: string, store: string): string | null {
  const home = realpathOrResolve(os.homedir());
  const stops = climbStops(undefined);
  const start = realpathOrResolve(cwd);
  const { gitRoot } = walkProjectMarkers(start, home, stops);
  if (gitRoot === null) return null;
  const taken = mainCheckoutHippoRoot(start, gitRoot, home, stops);
  const main = sharedCheckoutOf(gitRoot, home);
  if (taken === null || main === null) return null;
  if (!isSameFolder(path.join(taken, HIPPO_DIR), store)) return null;
  return path.join(gitRoot, path.relative(main, taken));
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
