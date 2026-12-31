// Store helpers the CLI verbs share: init checks, git learning, what git says of the store's files
// and the auth root.
// This module must never import cli.ts.

import * as path from 'node:path';
import { isSharedStore } from '../../host/config-file.js';
import { HIPPO_DIR, SHARED_STORE_SKIP } from '../../base/util/agent-homes.js';
import { isImport } from '../../base/memory/agent-memory-tools.js';
import { Layer, type MemoryEntry } from '../../base/memory/entry.js';
import type { ChurnStaleResult } from '../../api/sleep/churn.js';
import { isGlobalStoreRoot, isInitialized } from '../../host/project-identity.js';
import { GIT_CALL_TIMEOUT_MS } from '../../base/util/time.js';
import { processGit } from '../../infra/git-runner.js';
import { cliApiContext, cliInitGlobal, type CliContext } from './api-context.js';
import { fail } from './exit.js';
import { type CliFlags, boolFlag, spokenWords } from './flag-values.js';
import { cliGlobalRoot } from './cli-global.js';

export function requireInit(hippoRoot: string): void {
  if (isInitialized(hippoRoot)) return;
  if (isGlobalStoreRoot(hippoRoot)) {
    fail(`No global hippo store at ${hippoRoot}. Run \`hippo init --global\` first.`);
  }
  fail(
    `No hippo store at ${hippoRoot} (searched ${process.cwd()} and its parents up to your home directory). Run ` +
      `\`hippo init\` first.`,
  );
}

/** The folder a command runs in, as its context's machine names it. */
export function workingFolder({ infra }: Pick<CliContext, 'infra'>): string {
  return (
    infra.machine.cwd ?? fail('This command needs a working folder, and its context names none.')
  );
}

// About a million memory files.
const GIT_LIST_MAX_BYTES = 32 * 1024 * 1024;
// A chat start still has to print the rules that are here, so it waits on git far less than init.
const CHAT_START_GIT_MS = 2_000;

/** git's output under the store, or null when the call failed. */
function gitInStore(hippoRoot: string, args: readonly string[], timeoutMs: number): string | null {
  const run = processGit.run(args, {
    cwd: hippoRoot,
    maxBuffer: GIT_LIST_MAX_BYTES,
    timeoutMs,
    stderr: 'drop',
  });
  return run.ok ? run.stdout : null;
}

/** The files under the store that match `specs` and git tracks; none outside a git repository. */
export function trackedByGit(hippoRoot: string, specs: readonly string[]): string[] {
  const listed = gitInStore(hippoRoot, ['ls-files', '--', ...specs], GIT_CALL_TIMEOUT_MS);
  return listed === null ? [] : listed.split('\n').filter(Boolean);
}

/** The tracked memory files that are, in the folder, as on the main branch of `origin`. A branch
 * under review holds text nobody accepted, and its row would outlive the checkout. */
export function mergedInGit(hippoRoot: string): string[] {
  const layers = Object.values(Layer);
  const names = (args: readonly string[]): string[] | null =>
    gitInStore(hippoRoot, args, CHAT_START_GIT_MS)?.split('\0').filter(Boolean) ?? null;
  // Else git writes the user's index, and a call stopped at its time limit leaves `index.lock` behind.
  const noWrite = ['-c', 'diff.autoRefreshIndex=false'];
  const diff = ['diff', '-z', '--name-only', '--relative', 'refs/remotes/origin/HEAD', '--'];
  const differ = names([...noWrite, ...diff, ...layers]);
  // No answer is not "no difference": with no main branch to compare, nothing counts as merged.
  if (differ === null) return [];
  const changed = new Set(differ);
  return (names(['ls-files', '-z', '--', ...layers]) ?? []).filter((name) => !changed.has(name));
}

/** Runs churn staleness for the repo this process runs in, against every store its memories can
 * live in. */
export async function runChurnStaleForRepo(
  hippoRoot: string,
  tenantId: string,
  dryRun: boolean,
): Promise<{ root: string; result: ChurnStaleResult }[]> {
  const ctx = cliApiContext(hippoRoot, tenantId);
  const { markChurnStaleInReach } = await import('../../api/sleep/churn.js');
  return markChurnStaleInReach(ctx, {
    root: hippoRoot,
    repoDir: workingFolder(ctx),
    dryRun,
  });
}

/** True, after one line, on a shared store: this account's commits and agent notes are not its
 * members' memories. */
export function skipLearnOnSharedStore(hippoRoot: string): boolean {
  if (!isSharedStore(hippoRoot)) return false;
  console.log(SHARED_STORE_SKIP);
  return true;
}

interface LearnFromRepoResult {
  added: number;
  skipped: number;
  lowInfo: number;
  learned: { id: string; text: string }[];
}

export interface LearnFromRepoOptions {
  readonly hippoRoot: string;
  readonly tenantId: string;
  readonly repoPath: string;
  readonly days: number;
  /** Prefixes each printed line, so a multi-repo scan says which repo spoke. */
  readonly label?: string;
  /** The context to learn on; a test hands in one whose ports it controls. */
  readonly ctx?: CliContext;
}

export async function learnFromRepo({
  hippoRoot,
  tenantId,
  repoPath,
  days,
  label,
  ctx = cliApiContext(hippoRoot, tenantId),
}: LearnFromRepoOptions): Promise<LearnFromRepoResult> {
  const prefix = label ? `[${label}] ` : '';
  const { learn, CLI_LEARN } = await import('../../api/sleep/learn.js');
  const result = await learn(ctx, {
    repoPath,
    days,
    profile: CLI_LEARN,
    intoGlobal: isGlobalStoreRoot(hippoRoot),
  });
  if (result.status === 'not-a-repo') {
    console.log(`${prefix}No git history found (or not a git repository).`);
    return { added: 0, skipped: 0, lowInfo: 0, learned: [] };
  }
  if (result.status !== 'scanned') {
    console.log(`${prefix}No fix/revert/bug commits found in the specified period.`);
    return { added: 0, skipped: 0, lowInfo: 0, learned: [] };
  }
  const { added, skipped, rejected, lowInfo, learned } = result;
  for (const { from, count } of result.invalidations) {
    console.log(`${prefix}   Invalidated ${count} memories referencing "${from}"`);
  }
  console.log(
    `${prefix}${added} new lessons added, ${skipped} duplicates skipped` +
      (rejected > 0 ? `, ${rejected} rejected value(s) skipped` : '') +
      (lowInfo > 0 ? `, ${lowInfo} low-information subject(s) dropped` : '') +
      '.',
  );
  return { added, skipped, lowInfo, learned };
}

/** The one quoted text a verb takes; a further word would be dropped without a sign. */
export function oneTextArg(
  words: readonly string[],
  noun: string,
  advice = `Put the whole ${noun} in quotes.`,
): string {
  const [text = '', ...rest] = words;
  const extra = spokenWords(rest);
  if (extra.length > 0) {
    fail(`Unexpected words after the ${noun}: "${extra.join(' ')}". ${advice}`);
  }
  return text;
}

/** The text a create verb takes, with or without a create word before it. */
export function createTextArg(
  args: readonly string[],
  noun: string,
  createWords: readonly string[] = ['new'],
): string {
  return oneTextArg(createWords.includes(args[0] ?? '') ? args.slice(1) : args, noun);
}

/** The one id a verb acts on; '' when none was typed. */
export function oneIdArg(words: readonly string[]): string {
  return oneTextArg(words, 'ID', 'This command takes one ID at a time. Nothing was changed.');
}

/** A memory a command missed in the project store, looked up in the global one, whose ids recall
 * prints beside the project's; null when it is not there either. */
export async function globalMemory(
  tenantId: string,
  id: string,
): Promise<{ ctx: CliContext; entry: MemoryEntry } | null> {
  if (!isInitialized(cliGlobalRoot())) return null;
  const ctx = cliApiContext(cliGlobalRoot(), tenantId);
  const { memoryGet } = await import('../../api/memories/memories.js');
  const entry = await memoryGet(ctx, id);
  return entry && { ctx, entry };
}

/** Why a write to the project store alone found no `id`, and where to run it if the global has it. */
export async function notFoundText(tenantId: string, id: string): Promise<string> {
  if (!(await globalMemory(tenantId, id))) return `Memory not found: ${id}`;
  const store = cliGlobalRoot();
  const folder = path.basename(store) === HIPPO_DIR ? path.dirname(store) : null;
  return (
    `Memory ${id} is in the global store (${store}). Nothing was changed.` +
    (folder ? ` To change it, run this command in ${folder}.` : '')
  );
}

export function resolveAuthRoot(hippoRoot: string, flags: CliFlags): string {
  if (boolFlag(flags, 'global')) {
    cliInitGlobal();
    return cliGlobalRoot();
  }
  requireInit(hippoRoot);
  return hippoRoot;
}

const OBJECT_VERBS: ReadonlyMap<string, string> = new Map([
  ['decision', 'decide'],
  ['prediction', 'predict'],
  ['incident', 'incident'],
  ['process', 'process'],
  ['policy', 'policy'],
  ['skill', 'skill'],
  ['project_brief', 'brief'],
  ['customer_note', 'note'],
]);

async function memoryFileKeepsText(source: string): Promise<string | null> {
  const { memoryFileOf } = await import('../../domain/agent-memories/source.js');
  const from = memoryFileOf(source);
  if (from === null) return null;
  const file = from.file === null ? '' : ` ${from.file}`;
  return (
    `  This note comes from ${from.tool}'s memory file${file}. ` +
    'Delete it there too, or hippo imports it again at the next sleep.'
  );
}

/** Read before a removal: the line that says which record keeps the text when its memory goes, as
 * a typed object and a session's log outlive their memory; null for any other memory. */
export async function recordKeepsText(
  hippoRoot: string,
  tenantId: string,
  id: string,
): Promise<string | null> {
  if (!isInitialized(hippoRoot)) return null;
  const { memoryGet } = await import('../../api/memories/memories.js');
  const row = await memoryGet(cliApiContext(hippoRoot, tenantId), id);
  const source = row?.source ?? '';
  if (source === 'auto-promote') {
    return `  The log of its session still holds this text. See: hippo session show --id ${row?.sourceSessionId}`;
  }
  if (isImport(source)) return memoryFileKeepsText(source);
  const verb = OBJECT_VERBS.get(source);
  if (verb === undefined) return null;
  return `  The ${source.replace('_', ' ')} it belongs to still holds this text. See: hippo ${verb} list`;
}
