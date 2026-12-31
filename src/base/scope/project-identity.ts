// What a project is and how a reader's rows match it: the nearest ancestor with `.hippo` (else
// `.git`), and never home or the temp root. Its name: `.hippo-project.json`, else the normalized
// `origin`, else the folder name. src/host/project-identity.ts walks the disk to resolve one.
import { BadRequestError } from '../errors/api-errors.js';
import type { MemoryEntry } from '../memory/entry.js';
import { MAX_ID_LEN } from '../util/limits.js';

/** The project a working directory belongs to. */
export interface ProjectIdentity {
  /** Realpath-resolved root directory of the project (the start dir when not in a project). */
  root: string;
  /** The project id rows are stamped with: the project file's id, the origin remote, or
   * legacyName; '' outside a project. */
  name: string;
  /** The folder rule rows written before ids carry: the root's lowercased basename, or its
   * repo's for a linked worktree with no `.hippo`. */
  legacyName: string;
  /** Every other name this root resolves to (the project file id, the origin remote even with
   * the rule off, legacyName), so rows written under an earlier id stay readable. */
  aliases?: readonly string[];
  /** The project's id in the shared store while only its folder names it: a folder's bare name may be
   * another project's too. */
  sharedName?: string;
  /** The global store stands inside this project, so a plain folder name there is its own. */
  holdsGlobalStore?: boolean;
  /** True when the directory resolves to the user home working set. */
  isHome: boolean;
}

/** Options for resolveProjectIdentity. Both fields are test seams; stopDir bounds the upward
 * walk so tests in a temp sandbox never reach the host's real markers. */
export interface ResolveProjectIdentityOptions {
  homeDir?: string;
  stopDir?: string;
}

/** A reader's project: a bare name, or an identity whose own rows may also carry its legacy
 * folder name. */
export type ProjectRef =
  | string
  | (Pick<
      ProjectIdentity,
      'name' | 'legacyName' | 'aliases' | 'sharedName' | 'holdsGlobalStore'
    > & {
      /** The rows are read from the folder's own store, which can hold names it had before. */
      readonly inOwnStore?: true;
    });

function isBareName(project: ProjectRef): project is string {
  return typeof project === 'string';
}

/** Whether the read is of the folder's own store. */
export function readsOwnStore(project: ProjectRef): boolean {
  return !isBareName(project) && project.inOwnStore === true;
}

/** The project whose names the rows must carry; undefined when no name filter applies. A project's own
 * store can hold names its folder had before, so there the names filter nothing. */
export function nameFilterProject<P extends ProjectRef>(project: P | undefined): P | undefined {
  return project && !readsOwnStore(project) ? project : undefined;
}

/** The id a reader's new rows are stamped with; '' outside a project. */
export function projectId(project: ProjectRef): string {
  return isBareName(project) ? project : project.name;
}

/** The id first, then each alias and the legacy name, as each was typed. */
function typedNames(project: ProjectRef): readonly string[] {
  if (isBareName(project) || project.name === '') return [projectId(project)];
  return [...new Set([project.name, ...(project.aliases ?? []), project.legacyName])].filter(
    (n) => n !== '',
  );
}

/** The names of the project a store stamps on a row that names none: none for a shared or a
 * user-global store. */
export function homeProjectNames(home: {
  readonly shared: boolean;
  readonly project: ProjectRef;
}): readonly string[] {
  return home.shared || projectId(home.project) === '' ? [] : projectNames(home.project);
}

/** Every origin_project value the reader's own rows carry: each name as typed, id first, and with
 * each accent in or beside its letter, since a Mac and a Linux computer spell one folder apart. */
export function projectNames(project: ProjectRef): readonly string[] {
  const forms = (n: string): string[] => [n, n.normalize('NFC'), n.normalize('NFD')];
  return [...new Set(typedNames(project).flatMap(forms))];
}

/** The project's remote id, its own name or an alias; any other name can be another repository's too. */
export function remoteName(project: ProjectRef): string | undefined {
  return typedNames(project).find((n) => n.includes('/'));
}

/** The names of `project` that another folder may have too: a plain folder name. Only a remote's id has
 * a slash. */
export function namesakeNames(project: ProjectRef): readonly string[] {
  if (isBareName(project) || project.holdsGlobalStore) return [];
  const own = sharedId(project).normalize('NFC');
  return projectNames(project).filter(
    (n) => n.normalize('NFC') !== own && !n.includes('/') && !isFolderId(n),
  );
}

/** `project` as the global store knows it: under a plain folder name stand the rows of every folder
 * that has it. */
export function inGlobalStore(
  project: Exclude<ProjectRef, string>,
): Pick<ProjectIdentity, 'name' | 'legacyName' | 'aliases'>;
export function inGlobalStore(project: ProjectRef): ProjectRef;
export function inGlobalStore(project: ProjectRef): ProjectRef {
  if (isBareName(project) || project.name === '') return project;
  const own = sharedId(project);
  const shared = namesakeNames(project);
  const aliases = typedNames(project).filter((n) => !shared.includes(n));
  return { name: own, legacyName: own, aliases };
}

/** Only the folder names the project: no project file and no origin remote. */
export function isNamedByFolder(project: Pick<ProjectIdentity, 'sharedName'>): boolean {
  return project.sharedName !== undefined;
}

/** The id the project's rows carry in the shared store. */
export function sharedId(project: Pick<ProjectIdentity, 'name' | 'sharedName'>): string {
  return project.sharedName ?? project.name;
}

/** A folder's own id: its name, then a mark that tells it from every other folder of that name. */
export function isFolderId(name: string): boolean {
  return /~[0-9a-f]{8}$/.test(name);
}

/** A copy that some folder of this bare name sent to the shared store: that folder still holds the
 * note, and nothing says it is this one. */
export function isNamesakeCopy(
  row: Pick<MemoryEntry, 'source' | 'parents' | 'originProject'>,
  project: ProjectRef,
): boolean {
  if (isBareName(project) || !row.originProject) return false;
  if (!namesakeNames(project).includes(row.originProject)) return false;
  return projectNames(project).some(isFolderId) && isSharedCopy(row);
}

/** A copy that a share made, or a merge of such copies. */
export function isSharedCopy(row: Pick<MemoryEntry, 'source' | 'parents'>): boolean {
  const merged = row.source === 'consolidation' && row.parents.some((id) => id.startsWith('g_'));
  return merged || /^(?:shared|promoted):/.test(row.source);
}

// Each project name is matched against every candidate row, so the caller's list stays short.
export const MAX_PROJECT_ALIASES = 10;
export const MCP_PROJECT_SCOPED_HEADER = 'X-Hippo-Project-Scoped';

/** Refuses a caller's project that is blank (it would stamp user-global), past the caps, or
 * unlike the resolver's ids: rows match verbatim, so a rewrite would split a project. Inner
 * spaces pass, since a checkout with no remote is named by its folder. */
export function assertCallerProject(project: {
  readonly name: string;
  readonly aliases?: readonly string[];
}): void {
  const { name, aliases = [] } = project;
  if (name.trim() === '') throw new BadRequestError('project name must not be blank');
  if (aliases.length > MAX_PROJECT_ALIASES) {
    throw new BadRequestError(`project aliases: at most ${MAX_PROJECT_ALIASES}`);
  }
  if ([name, ...aliases].some((n) => n.length > MAX_ID_LEN)) {
    throw new BadRequestError(`project names: at most ${MAX_ID_LEN} characters each`);
  }
  if ([name, ...aliases].some((n) => n !== n.trim().toLowerCase() || /[:\p{Cc}]/u.test(n))) {
    throw new BadRequestError(
      'project names: lowercase, not padded, with no colon or control character',
    );
  }
}

/** Classifies a memory's origin_project against the active project. An empty current id (home or
 * markerless cwd) puts everything in scope; NULL/undefined origin (legacy row, or a shared-store
 * write naming none) counts as cross-project: deny by default for a security partition. */
export function classifyOriginProject(
  origin: string | null | undefined,
  current: ProjectRef,
): 'project' | 'user-global' | 'cross-project' {
  if (projectId(current) === '') return 'project';
  if (origin === undefined || origin === null) return 'cross-project';
  if (origin === '') return 'user-global';
  return projectNames(current).includes(origin) ? 'project' : 'cross-project';
}
