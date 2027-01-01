/** `hippo doctor`: a read-only health check (never creates a store, installs a hook or migrates
 * a database). Every non-passing check names the command that fixes it, so an agent can act on
 * the `--json` output. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findHippoStoreDir, isInitialized } from '../../host/project-identity.js';
import type { StoreGroups } from '../../base/ports/store.js';
import type { ProjectTagReads } from '../../base/ports/store/project-tags.js';
import { DEFAULT_CONFIG } from '../../base/config/config.js';
import { isSharedStore, loadConfig, unusedKeysIn } from '../../host/config-file.js';
import { type SpoolFs } from '../../infra/spool-files.js';
import { isEmbeddingAvailable, resolveEmbeddingModel } from '../../base/embeddings/local.js';
import { embeddingProviderKind } from '../../infra/embedding-provider.js';
import { modelWeightsOnDisk } from '../../infra/local-embedder.js';
import { CODEX_TRUST_LINE, hippoPluginIsOn } from '../hooks-install/json-hooks.js';
import { ensureClaudeHooks, handlersOnOldLimits } from '../hooks-install/rules/claude-hooks.js';
import {
  HIPPO_PINNED_INJECT_MARKER,
  HIPPO_REPLY_SAVE_MARKER,
  HIPPO_SESSION_RULES_MARKER,
} from '../hooks-install/rules/shared.js';
import { isCodexPresent } from '../hooks-install/detect.js';
import { claudeConfigDir, codexHomeDir } from '../../base/util/agent-homes.js';
import { processEnv } from '../../base/util/env.js';
import { type JsonValue, isJsonObjectLiteral } from '../../base/util/json.js';
import { tryReadJsonFile } from '../../host/json-file.js';
import {
  databaseChecks,
  folderNameChecks,
  projectsCheck,
  renamedProjectChecks,
} from './doctor-store-checks.js';
import { cliGlobalRoot } from './cli-global.js';
import type { SavesInput } from './doctor-saves.js';

/** Outcome of one check. `fail` makes `hippo doctor` exit 1. */
export type DoctorStatus = 'pass' | 'warn' | 'fail' | 'info';

/** One check in a {@link DoctorReport}. */
export interface DoctorCheck {
  id: string;
  status: DoctorStatus;
  detail: string;
  /** Command or step that resolves a warn or fail. */
  fix?: string;
}

/** Result of {@link runDoctor}. */
export interface DoctorReport {
  ok: boolean;
  version: string;
  /** The store the checks ran against, or null when none exists. */
  store: string | null;
  checks: DoctorCheck[];
}

/** Inputs for {@link runDoctor}; defaults come from the process. */
export interface DoctorOptions {
  cwd?: string;
  /**
   * Home directory used to find agent configuration (~/.claude unless CLAUDE_CONFIG_DIR is set,
   * ~/.codex unless CODEX_HOME is).
   */
  home?: string;
  version: string;
  /** The tenant the CLI root resolved. */
  tenantId: string;
  nodeVersion?: string;
  /** Stands in for whether the embedding package resolves; tests pass it. */
  embeddingPackage?: boolean;
  now?: Date;
  /** Stands in for the fs the spool check reads; a test makes one call fail. */
  spoolFs?: SpoolFs;
  /** hippo.db's diagnostics under a folder doctor found; the caller's composition root opens the
   * store. */
  diagnosticsBodies: (hippoRoot: string) => DoctorStore;
}

/** What doctor reads of a store: its health and, for the global store, what a project repair
 * plans from. */
export type DoctorStore = Pick<StoreGroups, 'diagnostics'> & ProjectTagReads;

/** Minimum Node.js version hippo supports (package.json engines). */
export const MIN_NODE = '22.16.0';

function versionAtLeast(actual: string, min: string): boolean {
  const a = actual.replace(/^v/, '').split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

// A missing or corrupt file is the finding doctor reports, so null is the answer.
function readJson(file: string): JsonValue | null {
  return tryReadJsonFile(file) ?? null;
}

/** Whether `text` runs `marker`; the reply line starts with the words of the end line. */
function holdsHook(text: string, marker: string): boolean {
  return new RegExp(`${marker}(?! --turn)`).test(text);
}

// Trust lives in Codex's own config.toml rows, so only a save that worked shows the hooks are trusted.
function codexCheck(home: string, trustUnproven: boolean): DoctorCheck {
  const file = path.join(codexHomeDir(home, processEnv()), 'hooks.json');
  const parsed = readJson(file);
  // Codex drops every hook in a hooks.json it cannot parse, hippo's included.
  if (fs.existsSync(file) && !isJsonObjectLiteral(parsed)) {
    return {
      id: 'codex',
      status: 'warn',
      detail: "Codex's hooks.json is not a JSON object, so Codex runs no hook from it",
      fix: 'repair hooks.json, then run: hippo hook install codex',
    };
  }
  const text = JSON.stringify(parsed ?? '');
  const codexHooks: Array<[string, string]> = [
    ['hippo context --pinned-only', 'per-prompt memory'],
    ['hippo compact-resume', 'resume after compaction'],
    ['hippo pre-compact', 'saving before a compaction'],
    ['hippo post-compact', 'saving after a compaction'],
    [HIPPO_REPLY_SAVE_MARKER, 'saving when a reply ends'],
  ];
  const missing = codexHooks.filter(([marker]) => !holdsHook(text, marker)).map(([, what]) => what);
  if (missing.length === 0) return installedCodexCheck(trustUnproven);
  return {
    id: 'codex',
    status: 'warn',
    detail:
      missing.length === codexHooks.length
        ? "Codex found, but hippo's memory hooks are not installed"
        : `Codex: hippo hooks missing for ${missing.join(', ')}`,
    fix:
      'hippo hook install codex   (adds the hooks and wraps the codex command to save sessions; ' +
      'then trust the hooks once in /hooks)',
  };
}

function installedCodexCheck(trustUnproven: boolean): DoctorCheck {
  const installed = 'Codex: hippo memory hooks installed.';
  if (!trustUnproven) {
    return { id: 'codex', status: 'pass', detail: `${installed} ${CODEX_TRUST_LINE}` };
  }
  return {
    id: 'codex',
    status: 'warn',
    detail: `${installed} No Codex save seen yet, so the hooks may not be trusted. ${CODEX_TRUST_LINE}`,
    fix: 'open /hooks in Codex, trust each hippo hook, then finish one Codex chat and run hippo doctor again',
  };
}

function nodeCheck(node: string): DoctorCheck {
  return versionAtLeast(node, MIN_NODE)
    ? { id: 'node', status: 'pass', detail: `Node.js ${node}` }
    : {
        id: 'node',
        status: 'fail',
        detail: `Node.js ${node} is older than ${MIN_NODE}`,
        fix: `Install Node.js ${MIN_NODE} or newer`,
      };
}

interface StoreChoice {
  store: string | null;
  check: DoctorCheck;
}

/** The store the checks run against (project first, then global), and the check that says which. */
function storeCheck(local: string | null, globalRoot: string, hasGlobal: boolean): StoreChoice {
  if (local !== null && isInitialized(local)) {
    return {
      store: local,
      check: {
        id: 'store',
        status: 'pass',
        detail: `project store at ${local}${hasGlobal ? ` (global store at ${globalRoot} too)` : ''}`,
      },
    };
  }
  if (local !== null) {
    // The walk stops at the first .hippo it finds, so a bare one (no hippo.db) blocks a parent or
    // global store too.
    return {
      store: null,
      check: {
        id: 'store',
        status: 'fail',
        detail: `${local} has no hippo.db, so hippo commands run here stop at it`,
        fix: `run hippo init in ${path.dirname(local)}, or remove that .hippo folder`,
      },
    };
  }
  if (hasGlobal) {
    return {
      store: globalRoot,
      check: {
        id: 'store',
        status: 'warn',
        detail: `no project store here; using the global store at ${globalRoot}`,
        fix: 'hippo init   (in the project root)',
      },
    };
  }
  return {
    store: null,
    check: {
      id: 'store',
      status: 'fail',
      detail: 'no hippo store found (project or global)',
      fix: 'hippo init   (in the project root), or hippo init --global',
    },
  };
}

// Each hook and what it does, so a partial install says what is missing.
const CLAUDE_CODE_HOOKS: ReadonlyArray<readonly [string, string]> = [
  ['hippo context --pinned-only', 'per-prompt memory'],
  ['hippo session-rules', 'your rules at session start'],
  ['hippo last-sleep', 'the last sleep summary at session start'],
  ['hippo session-end', 'session-end capture and sleep'],
  [HIPPO_REPLY_SAVE_MARKER, 'saving what you typed when a reply ends'],
  ['hippo pre-compact', 'compaction snapshot and memories request'],
  ['hippo compact-resume', 'resume after compaction'],
  ['hippo post-compact', 'saving the memories a compaction lists'],
  ['hippo capture-error', 'failed-tool capture'],
  ['hippo note-written', 'importing memory notes when Claude Code writes them'],
];

function claudeCodeCheck(home: string, hooksOff: string | null): DoctorCheck {
  const claudeDir = claudeConfigDir(home, processEnv());
  if (!fs.existsSync(claudeDir)) {
    return {
      id: 'claude-code',
      status: 'info',
      detail: 'Claude Code not found; other agents can use hippo over MCP (hippo mcp)',
    };
  }
  if (hooksOff !== null) {
    return {
      id: 'claude-code',
      status: 'warn',
      detail: `disableAllHooks is true in ${hooksOff}, so no hook runs and hippo saves nothing`,
      fix: `remove disableAllHooks from ${hooksOff}`,
    };
  }
  const file = path.join(claudeDir, 'settings.json');
  return claudeHooksCheck(fs.existsSync(file) ? readJson(file) : {});
}

function oldLimitProblem(settings: JsonValue): string {
  const old = new Set(handlersOnOldLimits(settings).map(({ marker }) => marker));
  if (!old.size) return '';
  const rules = old.has(HIPPO_PINNED_INJECT_MARKER) || old.has(HIPPO_SESSION_RULES_MARKER);
  return (
    `short time limits on ${[...old].join(', ')}. On a busy computer Claude Code ends a slow hook: its work is lost` +
    (rules ? ' and the session may run without your rules' : '')
  );
}

/** Grades the hooks from the settings file: the plugin, every hook, none, some, or old limits. */
function claudeHooksCheck(settings: JsonValue | null): DoctorCheck {
  const id = 'claude-code';
  if (hippoPluginIsOn(settings)) {
    return {
      id,
      status: 'pass',
      detail:
        'Claude Code: hippo plugin enabled (all hooks, including compaction and failed-tool capture)',
    };
  }
  // A copy, since ensureClaudeHooks adds a missing `hooks` key to what it gets.
  if (!isJsonObjectLiteral(settings) || ensureClaudeHooks({ ...settings }) === null) {
    return {
      id,
      status: 'warn',
      detail: 'Claude Code: settings.json is not a JSON object hippo can merge into',
      fix: 'fix settings.json, then run `hippo hook install claude-code`',
    };
  }
  const text = JSON.stringify(settings);
  const missing = CLAUDE_CODE_HOOKS.filter(([marker]) => !holdsHook(text, marker)).map(
    ([, what]) => what,
  );
  const old = oldLimitProblem(settings);
  if (missing.length === 0 && !old) {
    return {
      id,
      status: 'pass',
      detail:
        'Claude Code: all hippo hooks installed, including compaction and failed-tool capture',
    };
  }
  const none = missing.length === CLAUDE_CODE_HOOKS.length;
  const absent = none
    ? 'no hippo hooks are installed'
    : `hippo hooks missing for ${missing.join(', ')}`;
  const problems = [missing.length ? absent : '', old].filter(Boolean);
  const note = !none && missing.length ? '   (hooks you removed stay out)' : '';
  return {
    id,
    status: 'warn',
    detail: `Claude Code: ${problems.join('; ')}`,
    fix: `hippo hook install claude-code${note}`,
  };
}

/** Whether this setup saves a reply at all: a shared store and `userMessages: false` do not. */
function savesReplies(store: string | null): boolean {
  return store !== null && !isSharedStore(store) && loadConfig(store).capture.userMessages;
}

/** Each agent's hooks check, and the line that says when it last saved. */
async function agentChecks(input: SavesInput): Promise<DoctorCheck[]> {
  // Loaded here, so commands that only share this file do not load the chat readers.
  const { claudeSaves, codexSaves, hooksOffFile } = await import('./doctor-saves.js');
  const { home, cwd } = input;
  const checks = [claudeCodeCheck(home, hooksOffFile(home, cwd))];
  if (fs.existsSync(claudeConfigDir(home, processEnv()))) checks.push(claudeSaves(input).line);
  if (isCodexPresent(home)) {
    const { line, saved, unsaved, oldChats } = codexSaves(input);
    // Old chats and no save: a trusted person idle for a month, whose cursor was pruned.
    const trustUnproven = input.repliesSaved && !saved && (unsaved > 0 || !oldChats);
    checks.push(codexCheck(home, trustUnproven), line);
  }
  return checks;
}

/** Run every check. Never throws for a broken install; broken parts become failed checks. */
export async function runDoctor(opts: DoctorOptions): Promise<DoctorReport> {
  const cwd = opts.cwd ?? process.cwd();
  const home = opts.home ?? os.homedir();
  const now = opts.now ?? new Date();
  const checks: DoctorCheck[] = [];

  checks.push(nodeCheck(opts.nodeVersion ?? process.versions.node));

  const local = findHippoStoreDir(cwd);
  const globalRoot = cliGlobalRoot();
  const hasGlobal = isInitialized(globalRoot);
  const { store, check } = storeCheck(local, globalRoot, hasGlobal);
  checks.push(check);
  if (store !== null) {
    checks.push(...(await databaseChecks(opts.diagnosticsBodies(store), store, now, opts.spoolFs)));
  }
  if (store !== null && store === local && path.resolve(local) !== path.resolve(globalRoot)) {
    checks.push(
      ...(await renamedProjectChecks(opts.diagnosticsBodies(local), local, opts.tenantId)),
    );
  }

  const roots = new Set([...(store === null ? [] : [store]), ...(hasGlobal ? [globalRoot] : [])]);
  checks.push(...[...roots].flatMap(configKeysCheck));
  const holdoutRateBp = store === null ? 0 : loadConfig(store).pilot.holdoutRateBp;
  if (holdoutRateBp > 0) {
    checks.push({
      id: 'pilot',
      status: 'info',
      detail:
        `pilot holdout on: about ${holdoutRateBp / 100}% of sessions get no memories pushed by hippo ` +
        `(pilot.holdoutRateBp=${holdoutRateBp})`,
    });
  }
  if (hasGlobal) {
    const global = opts.diagnosticsBodies(globalRoot);
    checks.push(await projectsCheck(global, opts.tenantId));
    checks.push(...(await folderNameChecks(global, cwd, opts.tenantId)));
  }

  const repliesSaved = savesReplies(store);
  checks.push(...(await agentChecks({ home, cwd, now, stores: [...roots], repliesSaved })));

  checks.push(embeddingsCheck(store, opts.embeddingPackage));

  return { ok: !checks.some((c) => c.status === 'fail'), version: opts.version, store, checks };
}

/** A misspelt key reads as its default, so a setting someone turned off would stay on unseen. */
function configKeysCheck(hippoRoot: string): DoctorCheck[] {
  const unused = unusedKeysIn(hippoRoot);
  if (unused.length === 0) return [];
  return [
    {
      id: 'config',
      status: 'warn',
      detail: `hippo does not know these settings, so they do nothing: ${unused.join(', ')}`,
      fix: `correct or delete them in ${path.join(hippoRoot, 'config.json')}`,
    },
  ];
}

/** The package alone does not embed: the model's weights must also be on disk. */
function embeddingsCheck(
  store: string | null,
  packageInstalled: boolean = isEmbeddingAvailable(),
): DoctorCheck {
  if (!packageInstalled) {
    return {
      id: 'embeddings',
      status: 'info',
      detail: 'embeddings not installed; recall uses BM25 (optional: hippo embed --help)',
    };
  }
  const embeddings = store === null ? DEFAULT_CONFIG.embeddings : loadConfig(store).embeddings;
  const provider = embeddingProviderKind(embeddings);
  if (provider !== 'local') {
    return {
      id: 'embeddings',
      status: 'info',
      detail: `embeddings use the ${provider} provider (hybrid search)`,
    };
  }
  const model = resolveEmbeddingModel(embeddings);
  if (modelWeightsOnDisk(model)) {
    return {
      id: 'embeddings',
      status: 'info',
      detail: 'local embeddings available (hybrid search)',
    };
  }
  return {
    id: 'embeddings',
    status: 'warn',
    detail:
      `embedding package is installed but model ${model} is not downloaded yet, ` +
      'so recall uses keyword search until it is',
    fix: 'hippo embed',
  };
}

/** Human-readable rendering of a {@link DoctorReport}. */
export function formatDoctor(report: DoctorReport): string {
  const mark = { pass: 'ok  ', warn: 'warn', fail: 'FAIL', info: 'info' } satisfies Record<
    DoctorStatus,
    string
  >;
  const lines = [`hippo ${report.version} doctor`, ''];
  for (const c of report.checks) {
    lines.push(`  [${mark[c.status]}] ${c.id.padEnd(11)} ${c.detail}`);
    if (c.fix && (c.status === 'warn' || c.status === 'fail')) {
      const fix = c.fix.replaceAll('\n', `\n${' '.repeat(26)}`);
      lines.push(`         ${''.padEnd(11)} fix: ${fix}`);
    }
  }
  lines.push('', report.ok ? 'No failures.' : 'Some checks failed; run the fix commands above.');
  return lines.join('\n');
}
