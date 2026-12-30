// The agent-memory import as each command runs it: which passes a store gets, which store each pass
// writes to, and what it lists. src/domain/agent-memories runs one pass.
import path from 'node:path';
import type { Machine } from '../base/util/agent-homes.js';
import {
  emptyReport,
  mergeReports,
  type ImportReport,
} from '../base/memory/agent-memory-report.js';
import { projectNames, sharedId, type ProjectIdentity } from '../base/scope/project-identity.js';
import {
  claudeTranscriptListing,
  transcriptNotesProject,
} from '../domain/agent-memories/claude-code.js';
import { runPass, type Pass, type SyncOptions } from '../domain/agent-memories/sync.js';
import type { AdapterContext } from '../domain/agent-memories/types.js';

export type { SyncOptions };
export { claudeNoteFolders, isClaudeMemoryNote } from '../domain/agent-memories/claude-code.js';

/**
 * init, sleep and `import --agents`: a local store gets its project pass then the user pass; the
 * global store the home folder's pass then the user pass.
 */
export async function importForStore(root: string, opts: SyncOptions): Promise<ImportReport> {
  const report = opts.machine.isGlobalRoot(root)
    ? await importHomeMemories(root, opts)
    : await importProjectMemories(root, opts);
  mergeReports(report, await importUserMemories(root, opts));
  return report;
}

/** The home folder's notes, user-global as a session at home files them, with legacy adoption and
 * no handover: the global store is their own store. */
async function importHomeMemories(globalRoot: string, opts: SyncOptions): Promise<ImportReport> {
  const ctx = context(opts.machine, { projectRoot: opts.machine.home });
  return runPass(
    {
      scope: 'project',
      target: globalRoot,
      invoking: globalRoot,
      list: (a) => a.list(ctx, 'project'),
      legacy: true,
      originProject: '',
      legacyOrigins: [],
      handover: false,
    },
    opts,
  );
}

/** A local store's project pass with legacy adoption; `init --scan` runs it per repository and
 * the user pass once. */
export async function importProjectMemories(
  root: string,
  opts: SyncOptions,
): Promise<ImportReport> {
  const ctx = context(opts.machine, { projectRoot: path.dirname(root) });
  return runPass(
    {
      scope: 'project',
      target: root,
      invoking: root,
      list: (a) => a.list(ctx, 'project'),
      legacy: true,
      originProject: undefined,
      legacyOrigins: [],
      handover: true,
    },
    opts,
  );
}

/** Every tool's user-level memory into the global store, created on demand, with no origin. */
export async function importUserMemories(
  invokingRoot: string,
  opts: SyncOptions,
): Promise<ImportReport> {
  const ctx = context(opts.machine, {});
  return runPass(
    {
      scope: 'user',
      target: opts.machine.globalRoot(),
      invoking: invokingRoot,
      list: (a) => a.list(ctx, 'user'),
      legacy: false,
      originProject: '',
      legacyOrigins: [],
      handover: false,
    },
    opts,
  );
}

/** Session end in a folder with no store of its own: the session's project into the global store
 * with its origin, the session folder's notes, then the user pass. */
export async function importAtSessionEnd(
  cwd: string,
  transcriptPath: string | undefined,
  opts: SyncOptions,
): Promise<ImportReport> {
  const globalRoot = opts.machine.globalRoot();
  const ctx = context(opts.machine, { projectRoot: cwd });
  const report = await runPass(
    {
      scope: 'project',
      target: globalRoot,
      invoking: globalRoot,
      list: (a) => a.list(ctx, 'project'),
      legacy: false,
      ...projectOrigins(opts.machine.projectIdentity(cwd), opts.machine),
      handover: false,
    },
    opts,
  );
  if (transcriptPath !== undefined) {
    mergeReports(report, await importSessionFolder(globalRoot, transcriptPath, cwd, opts));
  }
  mergeReports(report, await importUserMemories(globalRoot, opts));
  return report;
}

/** The session folder's notes under the project Claude filed them for, never cwd's: a session
 * begun at home keeps its home notes user-global wherever it ends. No git call, so post-compact
 * can run it. */
export async function importSessionFolder(
  root: string,
  transcriptPath: string,
  cwd: string | null,
  opts: SyncOptions,
): Promise<ImportReport> {
  const project = transcriptNotesProject(transcriptPath, cwd, opts.machine);
  if (project === null) return emptyReport();
  // A project store takes its own project's notes; another project's, or home's, go to the global
  // store, which parts them by origin.
  const { machine } = opts;
  const here = machine.projectIdentity(path.dirname(root));
  const own = machine.isGlobalRoot(root) || sharedId(project) === sharedId(here);
  const target = own ? root : machine.globalRoot();
  const ctx = context(opts.machine, {});
  return runPass(
    {
      scope: 'project',
      target,
      invoking: root,
      legacy: false,
      ...projectOrigins(project, machine.isGlobalRoot(target) ? machine : null),
      handover: false,
      list: (a) => (a.tool === 'claude-code' ? claudeTranscriptListing(ctx, transcriptPath) : null),
    },
    opts,
  );
}

/** The names a pass files a project's notes under: a store of its own takes the name its other rows
 * carry. A container is found by its path too, so the bare folder names of older rows are safe to
 * look under. */
function projectOrigins(
  project: ProjectIdentity,
  inGlobal: Machine | null,
): Pick<Pass, 'originProject' | 'legacyOrigins'> {
  const originProject = inGlobal?.globalOrigin(project.root) ?? project.name;
  const legacyOrigins = projectNames(project).filter((name) => name !== originProject);
  return { originProject, legacyOrigins };
}

function context(machine: Machine, extra: Pick<AdapterContext, 'projectRoot'>): AdapterContext {
  return { ...machine, ...extra };
}
