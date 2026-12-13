import * as fs from 'node:fs';
import * as path from 'node:path';
import { errorCode, errorMessage, log, errorFields } from '../base/util/log.js';
import { isJsonObject, isJsonString, parseJson } from '../base/util/json.js';
import { writeFileAtomic } from './atomic-write.js';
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

export function registerWorkspace(globalRoot: string, projectDir: string): WorkspaceRegistry {
  const registry = loadWorkspaceRegistry(globalRoot);
  registry.workspaces = [
    ...new Set([...registry.workspaces, normalizeWorkspace(projectDir)]),
  ].sort();
  saveWorkspaceRegistry(globalRoot, registry);
  return registry;
}

export function listRegisteredWorkspaces(globalRoot: string): string[] {
  return loadWorkspaceRegistry(globalRoot).workspaces;
}

export function isGoneEntry(statCode: string | undefined, rootExists: boolean): boolean {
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

export function volumeRootOf(entry: string): string {
  return REMOVABLE_MOUNT.exec(entry)?.[0] ?? path.parse(entry).root;
}

// SHORTCUT: a mount point that keeps its empty folder when unmounted (/mnt/<n>) reads as gone; read the mount table.
export function pruneGoneWorkspaces(globalRoot: string): string[] {
  const { workspaces } = loadWorkspaceRegistry(globalRoot);
  const gone = workspaces.filter((entry) =>
    isGoneEntry(statCodeOf(entry), fs.existsSync(volumeRootOf(entry))),
  );
  if (gone.length > 0) {
    saveWorkspaceRegistry(
      globalRoot,
      { version: 1, workspaces: workspaces.filter((entry) => !gone.includes(entry)) },
      false,
    );
  }
  return gone;
}
