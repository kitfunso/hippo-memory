// `hippo init`: create a store and wire the detected agents' instruction files, hooks and daily
// runner.

import { envSkipAutoIntegrations } from '../../base/util/env.js';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { installJsonHooks, saysPluginGivesHooks } from '../hooks-install/json-hooks.js';
import { writeFileAtomic } from '../../host/atomic-write.js';
import { isCodexPresent } from '../hooks-install/detect.js';
import { isCodexWrapperInstalled } from '../hooks-install/codex-wrapper.js';
import { installOpencodePlugin } from '../hooks-install/opencode.js';
import { initMemoryStore } from '../../api/store-init.js';
import {
  isGlobalStoreRoot,
  isInitialized,
  isSameFolder,
  sharedCheckoutOf,
  worktreeFolderFor,
} from '../../host/project-identity.js';
import { memoryCountAll, memoryList } from '../../api/memories/memories.js';
import { cliApiContext, cliInitGlobal, cliSyncOptions, cliMachine } from './api-context.js';
import { isGitRepo } from '../../base/ports/git.js';
import { processGit } from '../../infra/git-runner.js';
import {
  importForStore,
  importProjectMemories,
  importUserMemories,
} from '../../api/agent-memories.js';
import { currentMachine } from '../../infra/machine.js';
import { emptyReport, mergeReports } from '../../base/memory/agent-memory-report.js';
import { Layer } from '../../base/memory/entry.js';
import { MACHINE_FILES } from '../../host/key-gitignore.js';
import { registerWorkspace } from '../../host/workspace-registry.js';
import { realpathOrResolve } from '../../host/real-path.js';
import { fail } from './exit.js';
import {
  type CliFlags,
  numberFlag,
  stringFlag,
  type CommandContext,
  boolFlag,
} from './flag-values.js';
import { printError } from './output.js';
import { printAgentImport } from './print.js';
import { installHomeTargetsForInit, installOrWarn } from './home-targets.js';
import { errorCode, errorFields, errorMessage, log } from '../../base/util/log.js';
import {
  installCodexMemoryHooks,
  printLeftOutHooks,
  setupDailySchedule,
  skipsUnderNpx,
  warnClaudeSettingsUnusable,
  RAISED_LIMITS_LINE,
} from './install-steps.js';
import { learnFromRepo, skipLearnOnSharedStore, trackedByGit } from './shared.js';
import { appendHookBlock, HOOK_MARKERS, HOOKS, hippoBlock } from '../hooks-install/instructions.js';
import { expandHome, HIPPO_DIR } from '../../base/util/agent-homes.js';
import { SEED_DAYS_SCAN, SEED_DAYS_SINGLE } from './flag-defaults.js';
import { isEmbeddingAvailable } from '../../base/embeddings/local.js';
import { installLocalEmbedder } from './embedder-install.js';
import { loadConfig } from '../../host/config-file.js';
import { plural } from '../../base/util/format.js';
import { cliGlobalRoot } from './cli-global.js';
import { detectInstruction, inFrame } from '../../domain/trust/instruction-detect.js';
import { truncateWithEllipsis } from '../../base/util/ellipsize.js';

const LEARNED_LINE_CHARS = 120;

// An unreadable or vanished folder is expected while scanning; any other failure is worth a line.
const QUIET_SCAN_ERRORS: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR']);

function scanForGitRepos(rootDir: string, maxDepth = 2): string[] {
  const repos: string[] = [];
  function walk(dir: string, depth: number): void {
    if (depth > maxDepth) return;
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.')) {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (fs.existsSync(path.join(full, '.git'))) {
          repos.push(full);
        }
        if (depth < maxDepth) walk(full, depth + 1);
      }
    } catch (err) {
      const code = errorCode(err);
      if (!QUIET_SCAN_ERRORS.has(code)) {
        log.warn(`repo scan skipped ${dir}`, {
          code: code || 'unknown',
          reason: errorMessage(err),
          ...errorFields(err),
        });
      }
    }
  }
  if (fs.existsSync(path.join(rootDir, '.git'))) repos.push(rootDir);
  walk(rootDir, 0);
  return repos;
}

/** Whether `repo` is a worktree that uses its main checkout's store, so a scan makes none in it. */
function usesMainStore(repo: string, repos: readonly string[]): boolean {
  if (isInitialized(path.join(repo, HIPPO_DIR))) return false;
  const main = sharedCheckoutOf(repo);
  if (main === null) return false;
  return (
    fs.existsSync(path.join(main, HIPPO_DIR)) || repos.some((other) => isSameFolder(other, main))
  );
}

interface InitScannedRepoOptions {
  readonly repo: string;
  readonly tenantId: string;
  readonly globalRoot: string;
}

/** Creates the repo's store, or reads new memory files into it, and registers it; returns whether
 * it already existed. */
async function initScannedRepo({
  repo,
  tenantId,
  globalRoot,
}: InitScannedRepoOptions): Promise<boolean> {
  const repoHippo = path.join(repo, HIPPO_DIR);
  const alreadyExists = isInitialized(repoHippo);
  await initStoreFrom(repoHippo, tenantId);
  registerWorkspace(globalRoot, repo);
  return alreadyExists;
}

interface LearnScannedRepoOptions {
  repo: string;
  tenantId: string;
  seedDays: number;
  learn: boolean;
  machine: ReturnType<typeof currentMachine>;
  agentImport: ReturnType<typeof emptyReport>;
}

/** Seeds one scanned repo from git history and its agents' notes, unless --no-learn. */
async function learnScannedRepo(
  options: LearnScannedRepoOptions,
): Promise<Pick<Awaited<ReturnType<typeof learnFromRepo>>, 'added' | 'lowInfo'>> {
  const { repo, tenantId, seedDays, machine, agentImport } = options;
  const repoHippo = path.join(repo, HIPPO_DIR);
  const learn = options.learn && !skipLearnOnSharedStore(repoHippo);
  let added = 0;
  let lowInfo = 0;
  if (learn && isGitRepo(machine.git, repo)) {
    const result = await learnFromRepo({
      hippoRoot: repoHippo,
      tenantId,
      repoPath: repo,
      days: seedDays,
      label: path.basename(repo),
    });
    added = result.added;
    lowInfo = result.lowInfo;
  }
  if (learn) {
    mergeReports(
      agentImport,
      await importProjectMemories(repoHippo, cliSyncOptions(tenantId, machine)),
    );
  }
  return { added, lowInfo };
}

function printNoAgentConfig(where: string): void {
  console.log(
    `   No agent config found in ${where}. Run \`hippo setup\` to add hooks for the agents on this machine.`,
  );
}

function installScanHooks(repos: readonly string[]): void {
  // User-level hooks only: a hippo block in each repo's CLAUDE.md or AGENTS.md would leave a diff
  // in every repo.
  const agents = detectAgentHooks(repos);
  if (agents.length === 0) printNoAgentConfig('these repositories');
  installUserLevelHooks(agents, true);
}

function initGlobalFirst(): string {
  const globalRoot = cliGlobalRoot();
  if (!isInitialized(globalRoot)) {
    cliInitGlobal();
    console.log(`Initialized global store at ${globalRoot}\n`);
  }
  return globalRoot;
}

interface ScanSummary {
  readonly repoCount: number;
  readonly totalLessons: number;
  readonly totalLowInfo: number;
  readonly failed: number;
}

function printScanSummary({ repoCount, totalLessons, totalLowInfo, failed }: ScanSummary): void {
  console.log(
    `\n${repoCount} repositories, ${totalLessons} new lessons learned` +
      (totalLowInfo > 0 ? `, ${totalLowInfo} low-information subject(s) dropped` : '') +
      (failed > 0 ? `, ${failed} failed` : '') +
      '.',
  );
}

interface RepoScan extends Omit<LearnScannedRepoOptions, 'repo'> {
  readonly globalRoot: string;
}

/** Inits, seeds and lists one repo. */
async function initListedRepo(
  repo: string,
  scan: RepoScan,
): Promise<Pick<ScanSummary, 'totalLessons' | 'totalLowInfo'>> {
  const alreadyExists = await initScannedRepo({ ...scan, repo });
  const { added, lowInfo } = await learnScannedRepo({ ...scan, repo });
  const status = alreadyExists ? 'existing' : 'new';
  const entries = await memoryList(cliApiContext(path.join(repo, HIPPO_DIR), scan.tenantId), {
    everyTenant: true,
  });
  console.log(
    `  ${path.basename(repo).padEnd(25)} ${status.padEnd(10)} ${entries.length} ` +
      `memories${added > 0 ? ` (+${added} from git)` : ''}`,
  );
  hintTrackedMachineFiles(path.join(repo, HIPPO_DIR));
  return { totalLessons: added, totalLowInfo: lowInfo };
}

/** Each repo in turn; one that fails, such as on a broken config.json, stops only itself. */
async function initEachScannedRepo(
  repos: readonly string[],
  scan: RepoScan,
): Promise<Omit<ScanSummary, 'repoCount'>> {
  // Rolled up so the cross-repo summary reports the gate too: a dropped subject is never invisible.
  const totals = { totalLessons: 0, totalLowInfo: 0, failed: 0 };
  for (const repo of repos) {
    try {
      const { totalLessons, totalLowInfo } = await initListedRepo(repo, scan);
      totals.totalLessons += totalLessons;
      totals.totalLowInfo += totalLowInfo;
    } catch (err) {
      totals.failed += 1;
      printError(`  ${path.basename(repo).padEnd(25)} failed: ${errorMessage(err)}`);
      log.debug(`init --scan: ${repo} failed`, errorFields(err));
      process.exitCode = 1;
    }
  }
  return totals;
}

async function initScannedRepos(scanDir: string, tenantId: string, flags: CliFlags): Promise<void> {
  const resolved = path.resolve(expandHome(scanDir, os.homedir()));
  console.log(`Scanning ${resolved} for git repositories...\n`);

  const found = scanForGitRepos(resolved);
  if (found.length === 0) {
    console.log('No git repositories found.');
    return;
  }
  const repos = found.filter((repo) => !usesMainStore(repo, found));
  const left = found.length - repos.length;
  if (left > 0) {
    const trees = plural(left, 'worktree');
    console.log(`Left out ${trees}. A worktree uses the store of its main checkout.`);
  }

  console.log(`Found ${repos.length} repositories:\n`);

  const stores = [cliGlobalRoot(), ...repos.map((repo) => path.join(repo, HIPPO_DIR))];
  const hadStores = stores.some((store) => isInitialized(store));
  const embedderAdded = maybeInstallEmbedder(cliGlobalRoot(), flags);
  const globalRoot = initGlobalFirst();
  const seedDays = numberFlag(flags, 'days') ?? SEED_DAYS_SCAN;
  const machine = cliMachine();
  const agentImport = emptyReport();
  const learn = !boolFlag(flags, 'no-learn');
  const scan: RepoScan = { tenantId, globalRoot, seedDays, learn, machine, agentImport };
  const totals = await initEachScannedRepo(repos, scan);

  printScanSummary({ repoCount: repos.length, ...totals });
  if (learn) {
    mergeReports(
      agentImport,
      await importUserMemories(globalRoot, cliSyncOptions(tenantId, machine)),
    );
    printAgentImport(agentImport, '');
  }
  console.log(`Global store: ${globalRoot}`);
  if (embedderAdded && (hadStores || !isEmbeddingAvailable())) {
    console.log(
      'Memories stored before now have no vectors yet: run `hippo embed` in each project ' +
        'and `hippo embed --global` to add them.',
    );
  }
  if (initInstallsIntegrations(flags)) installScanHooks(repos);
  if (!boolFlag(flags, 'no-schedule')) {
    setupDailySchedule(globalRoot);
  }
  console.log(`\nRun \`hippo sleep\` in any project to consolidate and auto-share to global.`);
}

async function initGlobalOnly(tenantId: string, flags: CliFlags): Promise<void> {
  const globalRoot = cliGlobalRoot();
  const alreadyExists = isInitialized(globalRoot);
  const embedderAdded = maybeInstallEmbedder(globalRoot, flags);
  if (alreadyExists) {
    console.log('Already initialized global store at', globalRoot);
    if (embedderAdded) await printEmbedHint(globalRoot, tenantId, 'hippo embed --global');
  } else {
    cliInitGlobal();
    console.log('Initialized global Hippo store at', globalRoot);
  }
  if (!boolFlag(flags, 'no-learn')) {
    printAgentImport(await importUserMemories(globalRoot, cliSyncOptions(tenantId, cliMachine())));
  }
  if (embedderAdded && !alreadyExists) {
    await hintFirstRun(globalRoot, tenantId, 'hippo embed --global');
  }
}

function printLearned(learned: { id: string; text: string }[], added: number): void {
  if (learned.length === 0) return;
  console.log('What hippo learned from this repository:');
  for (const { id, text } of learned) {
    // A commit subject is anyone's text, so one that reads as an order prints as quoted data.
    const kind = detectInstruction(text).flagged ? 'member' : null;
    console.log(`  [${id}] ${inFrame(kind, truncateWithEllipsis(text, LEARNED_LINE_CHARS))}`);
  }
  if (added > learned.length) console.log(`  ... and ${added - learned.length} more`);
  console.log('Remove a line that is wrong: hippo reject <id> --reason "<why>"');
}

async function seedFromGitHistory(
  hippoRoot: string,
  tenantId: string,
  flags: CliFlags,
): Promise<void> {
  if (!isGitRepo(processGit, process.cwd())) return;
  const seedDays = numberFlag(flags, 'days') ?? SEED_DAYS_SINGLE;
  console.log(`\n   Seeding memories from last ${seedDays} days of git history...`);
  const { added, skipped, learned } = await learnFromRepo({
    hippoRoot,
    tenantId,
    repoPath: process.cwd(),
    days: seedDays,
  });
  if (added > 0) {
    console.log(`   Learned ${added} lessons from git (${skipped} duplicates skipped).`);
    printLearned(learned, added);
  } else {
    console.log(`   No matching commits found in git history.`);
  }
}

export async function handleInit(ctx: CommandContext): Promise<void> {
  await runInit(ctx);
  (await import('./star-ask.js')).maybeAskForStar(cliGlobalRoot(), ctx.flags);
}

/** In the global store's own folder the store found is that one, with no project beside it. */
function isInGlobalStore(hippoRoot: string): boolean {
  return isGlobalStoreRoot(hippoRoot) && hippoRoot === realpathOrResolve(process.cwd());
}

async function runInit({ hippoRoot, tenantId, flags }: CommandContext): Promise<void> {
  if (boolFlag(flags, 'scan')) {
    const scanDir = stringFlag(flags, 'scan') ?? os.homedir();
    await initScannedRepos(scanDir, tenantId, flags);
    return;
  }

  if (boolFlag(flags, 'global') || isInGlobalStore(hippoRoot)) {
    await initGlobalOnly(tenantId, flags);
    return;
  }

  refuseParentStore(hippoRoot, flags);
  const alreadyExists = isInitialized(hippoRoot);
  const embedderAdded = maybeInstallEmbedder(hippoRoot, flags);
  const fromFiles = await initStoreFrom(hippoRoot, tenantId);
  if (alreadyExists) {
    printExistingStore(hippoRoot, fromFiles);
    if (embedderAdded) await printEmbedHint(hippoRoot, tenantId, 'hippo embed');
  } else {
    console.log('Initialized Hippo at', hippoRoot);
    console.log('   Directories: buffer/ episodic/ semantic/ conflicts/');
    console.log('   Files: hippo.db stats.json');
  }
  hintTrackedMachineFiles(hippoRoot);

  const globalRoot = cliGlobalRoot();
  registerWorkspace(globalRoot, path.dirname(hippoRoot));

  if (initInstallsIntegrations(flags)) {
    autoInstallHooks();
  }

  // Auto-setup daily schedule (unless --no-schedule)
  if (!boolFlag(flags, 'no-schedule') && !boolFlag(flags, 'global')) {
    setupDailySchedule(globalRoot);
  }

  const learn = !boolFlag(flags, 'no-learn') && !skipLearnOnSharedStore(hippoRoot);
  // Seed with git history on first init (unless --no-learn)
  if (!alreadyExists && learn && !boolFlag(flags, 'global')) {
    await seedFromGitHistory(hippoRoot, tenantId, flags);
  }

  // Every run, not only the first: an agent's notes change between inits.
  if (learn) {
    printAgentImport(await importForStore(hippoRoot, cliSyncOptions(tenantId, cliMachine())));
  }
  if (embedderAdded && !alreadyExists) await hintFirstRun(hippoRoot, tenantId, 'hippo embed');
}

function printExistingStore(hippoRoot: string, fromFiles: number): void {
  console.log('Already initialized at', hippoRoot);
  if (fromFiles > 0) {
    console.log(`   Read in ${plural(fromFiles, 'new memory file', 'new memory files')}.`);
  }
}

/** Creates the store, or reads in the memory files that git tracks; how many it read in. The branch
 * of a worktree that uses this store can hold files that the main checkout does not have. */
async function initStoreFrom(hippoRoot: string, tenantId: string): Promise<number> {
  const tree = worktreeFolderFor(process.cwd(), hippoRoot);
  let read = 0;
  for (const from of [hippoRoot, ...(tree === null ? [] : [path.join(tree, HIPPO_DIR)])]) {
    const shared = trackedByGit(from, Object.values(Layer));
    read += await initMemoryStore(cliApiContext(hippoRoot, tenantId), shared, from);
  }
  return read;
}

/** An ignore line does not untrack a file git already has, and only the user may change what git
 * tracks. */
function hintTrackedMachineFiles(hippoRoot: string): void {
  const [first, ...rest] = trackedByGit(hippoRoot, MACHINE_FILES);
  if (first === undefined) return;
  const more = rest.length > 0 ? ` and ${rest.length} more` : '';
  const copyFirst = [first, ...rest].some((file) => file.startsWith('hippo.db'))
    ? `   Git also tracks ${HIPPO_DIR}/hippo.db, your live database. A restore, a pull or a branch switch\n` +
      `   replaces it: before each, stop your agents and \`hippo serve\` and copy ${HIPPO_DIR} out of the repo.\n` +
      `   Put hippo.db* back after it.\n`
    : '';
  console.log(
    `   Git tracks ${HIPPO_DIR}/${first}${more}, which each machine changes, so a pull can fail on it.\n` +
      copyFirst +
      `   To leave it out: \`git rm -r -q --cached ${HIPPO_DIR}\`, \`git add ${HIPPO_DIR}\`, then commit.`,
  );
}

/** The store search climbs, so a plain init below another store would write to that one unasked. */
function refuseParentStore(hippoRoot: string, flags: CliFlags): void {
  const cwd = realpathOrResolve(process.cwd());
  if (hippoRoot === path.join(cwd, HIPPO_DIR) || boolFlag(flags, 'use-parent')) return;
  // A worktree's chats use this store already, so init acts on it and makes none here.
  const tree = worktreeFolderFor(cwd, hippoRoot);
  if (tree !== null && isSameFolder(tree, cwd)) return;
  fail(
    `Found a hippo store in a parent folder: ${hippoRoot}\n` +
      `It is not in this folder (${cwd}). Nothing was changed.\n` +
      'To use the parent store from here, run `hippo init --use-parent`.\n' +
      `To start a store of its own here, make a folder named ${HIPPO_DIR} and run \`hippo init\` again.`,
  );
}

/** First in every init path: a killed install leaves no store to skip the first-run seed, and
 * the memories init writes get vectors as they land. */
function maybeInstallEmbedder(configRoot: string, flags: CliFlags): boolean {
  if (boolFlag(flags, 'no-embeddings')) return false;
  return installLocalEmbedder(loadConfig(configRoot).embeddings);
}

/** Node 24 cannot load a package that arrived during its own run, so a first run saves no vectors. */
async function hintFirstRun(root: string, tenantId: string, command: string): Promise<void> {
  if (!isEmbeddingAvailable()) await printEmbedHint(root, tenantId, command);
}

/** The embedder arrived after this store already held memories, and those have no vectors yet. */
async function printEmbedHint(root: string, tenantId: string, command: string): Promise<void> {
  const count = await memoryCountAll(cliApiContext(root, tenantId));
  if (count > 0) {
    const stored = plural(count, 'memory', 'memories');
    console.log(`   Run \`${command}\` to add vectors to the ${stored} stored before now.`);
  }
}

/**
 * Every write init makes into agent config (instruction blocks, hooks, plugins) is an automatic
 * integration, so one switch skips them all.
 */
function initInstallsIntegrations(flags: CliFlags): boolean {
  if (boolFlag(flags, 'no-hooks')) return false;
  if (!envSkipAutoIntegrations()) return !skipsUnderNpx('init added no hooks');
  console.log(
    '   HIPPO_SKIP_AUTO_INTEGRATIONS=1, so init left agent instruction files and hooks alone.',
  );
  return false;
}

/** Plain init: patch the detected agents' instruction files in cwd, then install their
 * user-level hooks. */
function autoInstallHooks(): void {
  const cwd = process.cwd();
  const agents = detectAgentHooks([cwd]);
  if (agents.length === 0) printNoAgentConfig('this project');
  const agentsMd = path.join(cwd, HOOKS.codex.file);
  // Read before patching: a re-run of init finds its own block and skips the Codex hint.
  const codexHint = !(
    fs.existsSync(agentsMd) && fs.readFileSync(agentsMd, 'utf8').includes(HOOK_MARKERS.start)
  );
  patchInstructionFiles(cwd, agents);
  installUserLevelHooks(agents, codexHint);
}

/** HOOKS keys of the agents with a marker file in any of dirs, in detector order. */
function detectAgentHooks(dirs: readonly string[]): string[] {
  // Map: filename to check -> hook key(s) to install
  const detectors: Array<{ files: string[]; hook: string }> = [
    { files: ['CLAUDE.md', '.claude/settings.json'], hook: 'claude-code' },
    { files: ['AGENTS.md', '.codex'], hook: 'codex' },
    // No Cursor row: Cursor reads the root AGENTS.md, which the rows either side patch.
    { files: ['.openclaw', 'AGENTS.md'], hook: 'openclaw' },
    { files: ['.opencode', 'opencode.json'], hook: 'opencode' },
    { files: ['.pi', '.pi/agent'], hook: 'pi' },
  ];

  return detectors
    .filter(({ files }) => dirs.some((dir) => files.some((f) => fs.existsSync(path.join(dir, f)))))
    .map(({ hook }) => hook);
}

function patchInstructionFiles(dir: string, agents: readonly string[]): void {
  // One block per file: several agents share AGENTS.md.
  const seen = new Set<string>();
  for (const hook of agents) {
    const hookDef = HOOKS[hook];
    if (!hookDef) continue;

    const targetPath = path.resolve(dir, hookDef.file);
    // Never create the file: a marker such as .codex or .claude/settings.json does not ask for a
    // new AGENTS.md or CLAUDE.md.
    if (!fs.existsSync(targetPath) || seen.has(targetPath)) continue;
    seen.add(targetPath);
    const existing = fs.readFileSync(targetPath, 'utf8');
    if (existing.includes(HOOK_MARKERS.start)) {
      refreshShippedBlock({ filePath: targetPath, text: existing, hook });
      continue;
    }
    appendHookBlock(targetPath, existing, hookDef);
    console.log(`   Auto-installed ${hook} hook in ${hookDef.file}`);
  }
}

interface ShippedBlockOptions {
  readonly filePath: string;
  readonly text: string;
  readonly hook: string;
}

/** Swap an unedited block from an earlier hippo for the current one; an edited block stays, with
 * a hint. */
function refreshShippedBlock({ filePath, text, hook }: ShippedBlockOptions): void {
  const block = hippoBlock(text);
  if (!block || (block.owner && HOOKS[block.owner].content === block.inner)) return;
  const { start, end, eol, owner } = block;
  const name = path.basename(filePath);
  if (!owner) {
    console.log(
      `   Left the edited hippo block in ${name} as is; \`hippo hook install ${hook} --force\` replaces it.`,
    );
    return;
  }
  writeFileAtomic(
    filePath,
    `${text.slice(0, start)}${eol}${HOOKS[owner].content.replace(/\n/g, eol)}${eol}${text.slice(end)}`,
  );
  console.log(`   Refreshed the ${owner} hippo block in ${name}`);
}

function installClaudeCodeSettingsHooks(hook: 'claude-code'): void {
  if (saysPluginGivesHooks('   ')) return;
  const result = installJsonHooks(hook);
  warnClaudeSettingsUnusable(result, '   ');
  printLeftOutHooks(result, '   ');
  if (result.raisedLimits) console.log(`   ${RAISED_LIMITS_LINE}`);
  if (result.installedSessionEnd) {
    console.log(`   Auto-installed hippo session-end SessionEnd hook in ${hook} settings`);
  }
  if (result.installedReplySave) {
    console.log(`   Auto-installed hippo session-end --turn Stop hook in ${hook} settings`);
  }
  if (result.installedSessionStart) {
    console.log(`   Auto-installed hippo last-sleep SessionStart hook in ${hook} settings`);
  }
  if (result.installedSessionRules) {
    console.log(`   Auto-installed hippo session-rules SessionStart hook in ${hook} settings`);
  }
  if (result.installedUserPromptSubmit) {
    console.log(`   Auto-installed hippo pinned-inject UserPromptSubmit hook in ${hook} settings`);
  }
  if (result.installedPreCompact) {
    console.log(`   Auto-installed hippo pre-compact PreCompact hook in ${hook} settings`);
  }
  if (result.installedCompactResume) {
    console.log(
      `   Auto-installed hippo compact-resume SessionStart(compact) hook in ${hook} settings`,
    );
  }
  if (result.installedPostCompact) {
    console.log(`   Auto-installed hippo post-compact PostCompact hook in ${hook} settings`);
  }
  if (result.installedCaptureError) {
    console.log(
      `   Auto-installed hippo capture-error PostToolUseFailure hook in ${hook} settings`,
    );
  }
  if (result.installedNoteWritten) {
    console.log(`   Auto-installed hippo note-written PostToolUse hook in ${hook} settings`);
  }
  if (result.migratedFromStop) console.log('   Moved the old sleep hook from Stop to SessionEnd');
  if (result.migratedSplitSessionEnd) {
    console.log(
      `   Migrated split sleep+capture SessionEnd entries → single detached hippo session-end`,
    );
  } else if (result.migratedLegacySessionEnd) {
    console.log(`   Migrated legacy SessionEnd entry to the new detached form`);
  }
}

function installOpencodeUserPlugin(): void {
  // opencode uses a TS plugin, not Claude Code's JSON-hook schema (see OPENCODE_PLUGIN_SOURCE in
  // src/surface/hooks-install/rules/opencode.ts).
  const result = installOpencodePlugin();
  if (result.installed) {
    console.log(`   Auto-installed hippo opencode plugin -> ${result.pluginPath}`);
  }
  if (result.migratedLegacyHooks) {
    console.log(
      `   Removed legacy Claude Code-style hooks block from opencode.json — opencode can now launch`,
    );
  }
  if (result.jsonRepairFailed) {
    console.log(
      `   WARNING: opencode.json is unparseable; legacy hooks block could not be auto-removed. Fix the file manually.`,
    );
  }
}

function installUserLevelHooks(agents: readonly string[], codexHint: boolean): void {
  for (const hook of agents) {
    if (hook === 'codex' && codexHint && !isCodexWrapperInstalled()) {
      console.log(
        '   Codex detected. To capture lessons when Codex exits: hippo hook install codex',
      );
    }
    installOrWarn('init', hook, () => {
      if (hook === 'codex' && isCodexPresent()) installCodexMemoryHooks('   ');
      else if (hook === 'claude-code') installClaudeCodeSettingsHooks(hook);
      else if (hook === 'opencode') installOpencodeUserPlugin();
    });
  }
  installHomeTargetsForInit('   ');
}
