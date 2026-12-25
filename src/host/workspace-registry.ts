import * as fs from 'node:fs';
import * as path from 'node:path';
import { errorCode, errorMessage, log, errorFields } from '../base/util/log.js';
import { isJsonObject, isJsonString, parseJson } from '../base/util/json.js';
import { writeFileAtomic } from './atomic-write.js';
import { takeFileLock } from './file-lock.js';
import { PRIVATE_DIR } from './private-dir.js';
import { realpathOrResolve } from './real-path.js';

interface WorkspaceRegistry {
  version: 1;
  workspaces: string[];
}

export function workspaceRegistryPath(globalRoot: string): string {
  return path.join(globalRoot, 'workspaces.json');
}

export function normalizeWorkspace(projectDir: string): string {
  const real = realpathOrResolve(projectDir);
  return process.platform === 'win32' ? real.replace(/\\/g, '/') : real;
}

function loadWorkspaceRegistry(globalRoot: string): WorkspaceRegistry {
  const workspaces = listedWorkspaceEntries(globalRoot).map(normalizeWorkspace).filter(Boolean);
  return { version: 1, workspaces: [...new Set(workspaces)].sort() };
}

export type CorruptRegistry = <E>(registryPath: string, err: E) => void;

export function listedWorkspaceEntries(
  globalRoot: string,
  onCorrupt: CorruptRegistry = setAsideCorruptRegistry,
): string[] {
  const registryPath = workspaceRegistryPath(globalRoot);
  const text = workspaceRegistryText(registryPath);
  return text === undefined ? [] : (workspaceEntriesIn(registryPath, text, onCorrupt) ?? []);
}

export function workspaceRegistryText(registryPath: string): string | undefined {
  if (!fs.existsSync(registryPath)) return undefined;
  try {
    return fs.readFileSync(registryPath, 'utf8');
  } catch (err) {
    log.warn(
      `workspace registry ${registryPath} could not be read (${errorMessage(err)}); starting with no workspaces`,
      errorFields(err),
    );
    return undefined;
  }
}

export function workspaceEntriesIn(
  registryPath: string,
  text: string,
  onCorrupt: CorruptRegistry = setAsideCorruptRegistry,
): string[] | undefined {
  try {
    const parsed = parseJson(text);
    const listed = isJsonObject(parsed) ? parsed['workspaces'] : undefined;
    const entries = Array.isArray(listed) ? listed : [];
    const strings = entries.filter(isJsonString);
    if (strings.length < entries.length) {
      log.warn(
        `workspace registry ${registryPath} has ${entries.length - strings.length} entries that are not paths; skipped`,
      );
    }
    return strings;
  } catch (err) {
    onCorrupt(registryPath, err);
    return undefined;
  }
}

function setAsideCorruptRegistry<E>(registryPath: string, err: E): void {
  const reason = errorMessage(err);
  const aside = `${registryPath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  try {
    fs.renameSync(registryPath, aside);
    log.warn(
      `workspace registry ${registryPath} is corrupt (${reason}); moved it to ${aside} and starting with no workspaces`,
      errorFields(err),
    );
  } catch (renameErr) {
    log.warn(
      `workspace registry ${registryPath} is corrupt (${reason}) and could not be moved aside ` +
        `(${errorMessage(renameErr)}); ` +
        `starting with no workspaces`,
      errorFields(renameErr),
    );
  }
}

export function saveWorkspaceRegistry(
  globalRoot: string,
  registry: WorkspaceRegistry,
  inPlace = true,
): void {
  fs.mkdirSync(globalRoot, PRIVATE_DIR);
  writeFileAtomic(
    workspaceRegistryPath(globalRoot),
    JSON.stringify(
      {
        version: 1,
        workspaces: [...new Set(registry.workspaces.map(normalizeWorkspace))].sort(),
      },
      null,
      2,
    ) + '\n',
    { inPlace },
  );
}

const LOCK_WAIT_MS = 3000;
const LOCK_TICK_MS = 20;

/** Runs one read-change-write of the registry while no other process does the same. After the wait it
 * runs anyway: a lost entry comes back at the next init, a failed init does not. */
function withRegistryLock<T>(globalRoot: string, change: () => T): T {
  fs.mkdirSync(globalRoot, PRIVATE_DIR);
  const file = `${workspaceRegistryPath(globalRoot)}.lock`;
  const idle = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + LOCK_WAIT_MS;
  let take = takeFileLock(file);
  while (take.kind === 'held' && Date.now() < deadline) {
    Atomics.wait(idle, 0, 0, LOCK_TICK_MS);
    take = takeFileLock(file);
  }
  try {
    return change();
  } finally {
    if (take.kind === 'taken') take.lock.release();
  }
}

export function registerWorkspace(globalRoot: string, projectDir: string): WorkspaceRegistry {
  return withRegistryLock(globalRoot, () => {
    const registry = loadWorkspaceRegistry(globalRoot);
    registry.workspaces = [
      ...new Set([...registry.workspaces, normalizeWorkspace(projectDir)]),
    ].sort();
    saveWorkspaceRegistry(globalRoot, registry);
    return registry;
  });
}

export function listRegisteredWorkspaces(globalRoot: string): string[] {
  return loadWorkspaceRegistry(globalRoot).workspaces;
}

function isGoneEntry(statCode: string | undefined, rootExists: boolean): boolean {
  return rootExists && (statCode === 'ENOENT' || statCode === 'ENOTDIR');
}

function statCodeOf(entry: string): string | undefined {
  try {
    fs.statSync(entry);
    return undefined;
  } catch (err) {
    return errorCode(err);
  }
}

const REMOVABLE_MOUNT =
  /^\/(?:Volumes\/[^/]+|media\/[^/]+\/[^/]+|run\/media\/[^/]+\/[^/]+|mnt\/[^/]+)(?=\/|$)/;

function volumeRootOf(entry: string): string {
  return REMOVABLE_MOUNT.exec(entry)?.[0] ?? path.parse(entry).root;
}

// SHORTCUT: a mount point that keeps its empty folder when unmounted (/mnt/<n>) reads as gone; read the mount table.
export function pruneGoneWorkspaces(globalRoot: string, workspaces: readonly string[]): string[] {
  const gone = workspaces.filter((entry) =>
    isGoneEntry(statCodeOf(entry), fs.existsSync(volumeRootOf(entry))),
  );
  if (gone.length === 0) return gone;
  withRegistryLock(globalRoot, () => {
    // An init may have added its project since `workspaces` was read.
    const file = workspaceRegistryPath(globalRoot);
    const text = workspaceRegistryText(file);
    const now = text === undefined ? undefined : workspaceEntriesIn(file, text);
    const kept = (now ?? workspaces).filter((entry) => !gone.includes(normalizeWorkspace(entry)));
    saveWorkspaceRegistry(globalRoot, { version: 1, workspaces: kept }, false);
  });
  return gone;
}
