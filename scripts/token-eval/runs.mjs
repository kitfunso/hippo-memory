// One (sequence, arm, seed) run: its dirs, env, settings and hippo store, plus the shared context and record writer.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HIPPO_JS, sh, cloneFresh } from './exec.mjs';
import { ARM_TABLE, DESIGNS, HIPPO_ARMS, allowlistOf, isRound4Design, armSettings, armEnv, armSet, childEnv, claudeModelOf, warmupEnv, writeHippoShim, startupTools } from './arms.mjs';
import { runDirs, freshRunDirs } from './homes.mjs';
import { stubBaseCommit, assertNoInstructionLinks, STUB_CLAUDE_MD, X3_STUB } from './workspace.mjs';
import { codexContext, writeCodexHome } from './codex.mjs';
import { lessonIndex } from './lessons.mjs';
import { assertNoPhraseInStub } from './leaks.mjs';
import { hippoBuild, refuseOffPins, claudePinned, codexPinned } from './pins.mjs';
import { writeFileAtomic } from './atomic-write.mjs';
import { lastJson } from './records.mjs';

// Loading or validating a tasks file never needs dist/; only a real run does.
let hippoLib = null;
export async function loadHippo() {
  if (hippoLib) return hippoLib;
  try {
    const [{ installJsonHooks }, { openHippoDb, closeHippoDb }, { tokensBySession }, { loadAllEntries }, { isInitialized }, { HOOK_SHORT_TIMEOUT_SECONDS }] = await Promise.all([
      import('../../dist/surface/hooks-install/json-hooks.js'), import('../../dist/db/index.js'), import('../../dist/store/sqlite/ledger/token-ledger.js'), import('../../dist/store/sqlite/fixtures.js'),
      import('../../dist/host/project-identity.js'), import('../../dist/surface/hooks-install/rules/install-plan.js'),
    ]);
    hippoLib = { installJsonHooks, openHippoDb, closeHippoDb, tokensBySession, loadAllEntries, isInitialized, promptHookTimeout: HOOK_SHORT_TIMEOUT_SECONDS };
  } catch (err) {
    throw new Error(`run npm run build first (ab-run needs dist/): ${err.message}`);
  }
  return hippoLib;
}

/** The settings hippo's installer writes for Claude Code, generated under a throwaway HOME. */
function hippoHookSettings(tmpHome) {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  try {
    hippoLib.installJsonHooks('claude-code');
    return JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** A hippo store's entries; none when it was never initialised. */
export const storeEntries = (hippoRoot) => (hippoLib.isInitialized(hippoRoot) ? hippoLib.loadAllEntries(hippoRoot) : []);

export function storeLeaks(hippoRoot, lines) {
  if (lines.length === 0) return false;
  const text = storeEntries(hippoRoot).map((e) => e.content).join('\n');
  return lines.some((l) => text.includes(l));
}

/** Hippo's sent tokens summed over every session id of the cell, the resume's own id included; keyed by session 1's id. */
export function hippoSentFor(hippoRoot, sessionIds) {
  if (!sessionIds.length || !hippoLib.isInitialized(hippoRoot)) return null;
  const db = hippoLib.openHippoDb(hippoRoot);
  try {
    const rows = hippoLib.tokensBySession(db, 'default', '1970-01-01T00:00:00.000Z').filter((r) => sessionIds.includes(r.sessionId));
    const total = (k) => rows.reduce((n, r) => n + r[k], 0);
    return { sessionId: sessionIds[0], sent: total('sent'), skipped: total('skipped'), injections: total('injections') };
  } catch {
    return null;
  } finally {
    hippoLib.closeHippoDb(db);
  }
}

/** Clone each sequence's repo into the cache, then refuse any task to be run (a screen's screen tasks too) whose stub tree checkoutBase would refuse or that holds a key phrase. */
export function cacheTaskRepos(spec, cacheDir, { screen = false } = {}) {
  // Finding a symlinked instruction file here saves abandoning a lockstep run midway.
  for (const s of spec.sequences) {
    const cached = path.join(cacheDir, s.id);
    if (!fs.existsSync(cached)) {
      fs.mkdirSync(cacheDir, { recursive: true });
      cloneFresh(s.repo, cached);
    }
    const screens = screen ? (spec.families ?? []).filter((f) => f.sequence === s.id && f.screen).map((f) => f.screen) : [];
    // A set X sequence may run in X3, whose stub adds its own CLAUDE.md text (E6 plan R22).
    const texts = s.set === 'X' ? [STUB_CLAUDE_MD, X3_STUB] : [STUB_CLAUDE_MD];
    for (const t of [...s.tasks, ...screens]) {
      for (const text of texts) {
        const stub = stubBaseCommit(cached, t.baseRef, text);
        assertNoInstructionLinks(cached, s.id, t, stub);
        assertNoPhraseInStub(spec, cached, s.id, t, stub);
      }
    }
  }
}

/** The warm-up calls: round 3 one on the --model flag; round 4 one per distinct model of the run's arms, in arm order, each in its own config dir.
 * Each entry holds the call's env, its `--model` args and the dir it runs in. */
function warmupCalls(ctx, effort, tag = '') {
  const base = path.join(ctx.outDir, `warmup${tag}`);
  const dirsAt = (warmDir) => ({ ...runDirs(warmDir, '', '', 0), claudeConfig: path.join(warmDir, 'claude-config') });
  if (!isRound4Design(ctx.design)) {
    const env = armEnv(DESIGNS.r3.noMemory, dirsAt(base), process.env, { passEnv: ctx.passEnv });
    return [{ model: null, warmDir: base, env, args: ctx.model ? ['--model', ctx.model] : [] }];
  }
  const models = [...new Set(ctx.arms.map((arm) => claudeModelOf(ctx.design, arm, null)))];
  if (!models.length) throw new Error('a round 4 run needs at least one arm');
  return models.map((model) => {
    const warmDir = path.join(base, model);
    return { model, warmDir, ...warmupEnv(ctx.design, model, dirsAt(warmDir), process.env, { passEnv: ctx.passEnv, effort, allowlist: allowlistOf(ctx.design) }) };
  });
}

/** One unrecorded call per entry, so the first recorded run does not alone pay the cold prompt-cache write.
 * Round 4 leaves warmups/<model>.start.json before the call and <model>.json after it, which the spend ledger reads. */
function warmUp(ctx, claude, calls, tag = '') {
  for (const w of calls) {
    fs.mkdirSync(w.env.CLAUDE_CONFIG_DIR, { recursive: true });
    const command = `${claude} ${['-p', '--output-format', 'json', '--setting-sources', 'project', '--strict-mcp-config', ...w.args].join(' ')}`;
    if (w.model === null) {
      sh(command, w.warmDir, w.env, 10 * 60_000, 'Reply with the single word OK.');
      continue;
    }
    const file = (suffix) => path.join(ctx.outDir, 'warmups', `${w.model}${tag}${suffix}`);
    writeFileAtomic(file('.start.json'), `${JSON.stringify({ model: w.model, configDir: w.env.CLAUDE_CONFIG_DIR })}\n`);
    const r = sh(command, w.warmDir, w.env, 10 * 60_000, 'Reply with the single word OK.');
    const result = lastJson(r.stdout);
    // Written on a failure too: the call may have spent before it died.
    writeFileAtomic(file('.json'), `${JSON.stringify({ model: w.model, status: r.status, total_cost_usd: result?.total_cost_usd ?? null, result })}\n`);
    if (r.status !== 0 || !result) throw new Error(`warm-up for ${w.model} failed (exit ${r.status})`);
  }
}

/** The shared context of a run or a screen: tools, limits, the lesson index, the cached repos, the Claude version, the warm-up calls. */
export async function openContext(opts) {
  await loadHippo();
  const { spec, outDir, claudeBin = 'claude', warmup = true, passEnv = [] } = opts;
  const { claude } = startupTools(claudeBin, process.env);
  fs.mkdirSync(outDir, { recursive: true });
  // outDir as HOME: hippo's store walk stops at HOME, so it must be an ancestor of every workspace.
  const ctx = {
    outDir, passEnv, claude, records: [], fakeHome: outDir, hookHome: path.join(outDir, 'hook-home'), cacheDir: path.join(outDir, 'repo-cache'),
    model: opts.model ?? null, maxBudgetUsd: opts.maxBudgetUsd ?? null, settleMs: opts.settleMs ?? 5000, permissionMode: opts.permissionMode ?? 'bypassPermissions',
    limitWaitMs: opts.limitWaitMs ?? 15 * 60_000, sessionTimeoutMs: opts.sessionTimeoutMs ?? 60 * 60_000, limitMaxWaits: opts.limitMaxWaits ?? 8 * 96, log: opts.log ?? console.log,
    lessons: lessonIndex(spec.families ?? []), recordsFile: opts.recordsFile ?? 'runs.jsonl', progress: opts.progress ?? {},
    ledgerFile: path.join(outDir, 'ledger.jsonl'), snapDir: path.join(outDir, 'snap'), canaries: opts.canaries ?? [], foreignDirs: [], leakedRuns: new Map(),
    operatorEnv: { ...process.env }, hippoBuild: opts.hippoBuild ?? hippoBuild(), tokenSchedule: opts.tokenSchedule ?? null, tokenVar: opts.tokenVar ?? null, token: null, readToken: opts.readToken ?? null,
    design: opts.design ?? DESIGNS.r3, arms: opts.arms ?? [], upstream: opts.upstream ?? null,
    // --venv's poetry folder and pip pin, or null; `removeTree` is the test seam for removing a task's venv.
    venv: opts.venv ?? null, removeTree: opts.removeTree ?? null,
    crashAt: opts.crashAt ?? null, stateDump: opts.stateDump ?? null, hippoJs: opts.hippoJs ?? null, checkpointSeam: opts.checkpointSeam ?? null,
  };
  cacheTaskRepos(spec, ctx.cacheDir, { screen: opts.screen === true });
  const calls = warmupCalls(ctx, opts.effort, opts.warmupTag ?? '');
  // The effort every spawn and the pins use: round 4's --effort, else its table's, read back from the env the call gets.
  if (isRound4Design(ctx.design)) ctx.effort = calls[0].env.CLAUDE_CODE_EFFORT_LEVEL;
  ctx.claudeVersion = sh(`${claude} --version`, outDir, calls[0].env).stdout.trim() || null;
  refuseOffPins(opts.pins, claudePinned(ctx), ctx);
  if (warmup) warmUp(ctx, claude, calls, opts.warmupTag ?? '');
  // Last, so a refused step above leaves no login copy; runAll closes the vault in its catch and after runSteps, and a screen never opens it.
  if ((opts.arms ?? []).some((a) => armSet(a) === 'X')) Object.assign(ctx, codexContext(opts, process.env, (tools) => refuseOffPins(opts.pins, codexPinned(tools), ctx)));
  return ctx;
}

/** A run's first step: fresh dirs under `name` (the sequence id unless a screen names its own), env, settings, shim; checkoutBase makes the work repo. */
export function startRun(ctx, s, arm, seed, name = s.id) {
  const dirs = runDirs(ctx.outDir, name, arm, seed);
  freshRunDirs(dirs);
  const run = runShape(ctx, s, arm, seed, name);
  if (HIPPO_ARMS.has(arm)) writeHippoShim(dirs.bin, ctx.fakeHome, ARM_TABLE[arm].shim, ctx.hippoJs);
  fs.mkdirSync(path.dirname(run.settingsFile), { recursive: true });
  fs.writeFileSync(run.settingsFile, settingsText(ctx, arm, ctx.hookHome, run.seedFile));
  if (armSet(arm) === 'X') writeCodexHome(ctx, run);
  return run;
}

const TAUGHT_HOOK = fileURLToPath(new URL('./taught-hook.mjs', import.meta.url));
const slashes = (p) => p.split(path.sep).join('/');
/** A taught 'hook' arm's one UserPromptSubmit entry, in the group shape and timeout hippo's installer gives its own prompt hook. */
const taughtHookSettings = (seedFile) => ({
  hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: [process.execPath, TAUGHT_HOOK, seedFile].map((p) => `"${slashes(p)}"`).join(' '), timeout: hippoLib.promptHookTimeout }] }] },
});

export const settingsText = (ctx, arm, hookHome = ctx.hookHome, seedFile = null) => {
  const hooks = HIPPO_ARMS.has(arm) ? hippoHookSettings(hookHome) : (ARM_TABLE[arm].taught === 'hook' ? taughtHookSettings(seedFile) : null);
  return JSON.stringify(armSettings(arm, hooks), null, 2);
};

export function runShape(ctx, s, arm, seed, name = s.id) {
  const dirs = runDirs(ctx.outDir, name, arm, seed);
  const env = armEnv(arm, dirs, process.env, { passEnv: ctx.passEnv, effort: ctx.effort, allowlist: allowlistOf(ctx.design) });
  const settingsFile = path.join(ctx.outDir, 'settings', `${name}-${arm}-seed${seed}.json`);
  // A taught 'hook' arm's rules, outside work/ and claude-config/ so no diff or memory surface holds them.
  const seedFile = path.join(ctx.outDir, 'taught', `${name}-${arm}-seed${seed}.md`);
  return {
    s, arm, seed, dirs, env, launchEnv: env, settingsFile, seedFile, cached: path.join(ctx.cacheDir, s.id), seenErrors: new Set(), changes: new Map(), taught: [], teachSeen: new Set(), captured: new Map(),
    rawDir: path.join(ctx.outDir, 'raw', name, arm, `seed${seed}`), runName: name,
  };
}

/** hippo init on the stub base (A2/A5, first task that runs), through the child env, with LLM extraction off and prompt recall pinned on. */
export function hippoInit(run, fakeHome) {
  const env = { ...childEnv(run.env), HOME: fakeHome, USERPROFILE: fakeHome };
  // --no-schedule: init would otherwise register a machine-wide Task Scheduler job.
  const r = sh(`"${process.execPath}" "${HIPPO_JS}" init --no-schedule`, run.dirs.work, env);
  if (r.status !== 0) throw new Error(`hippo init failed in ${run.dirs.work}: ${r.stderr.slice(-500)}`);
  const cfgPath = path.join(run.dirs.work, '.hippo', 'config.json');
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (err) {
    // init may write no config; an existence check first would race the read.
    if (err.code !== 'ENOENT') throw err;
  }
  // Pinned, so a change to hippo's promptRecall default cannot move what the arms receive.
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, extraction: { enabled: false }, pinnedInject: { ...cfg.pinnedInject, promptRecall: true } }, null, 2));
}

const SKIPPED = { setup: 'setup failed, skipped', leak: 'a leak voids this sequence and seed, skipped', 'ancestor-instructions': 'an instruction file sits above work/, skipped' };

export function writeRecord(ctx, record) {
  ctx.records.push(record);
  fs.appendFileSync(path.join(ctx.outDir, ctx.recordsFile),`${JSON.stringify(record)}\n`);
  const outcome = SKIPPED[record.invalid] ?? (record.resolved ? 'resolved' : 'not resolved');
  ctx.log(`${record.sequence} ${record.taskId} ${record.arm} seed${record.seed}: ${outcome}${record.costUsd ? `, $${record.costUsd.toFixed(4)}` : ''}${record.invalid ? ` (invalid: ${record.invalid})` : ''}`);
}

// Async, so a run inside a test worker never blocks the worker's RPC with its parent.
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

let afterSettle = () => {};

/** Test seam standing in for a background hook that writes during the wait (the lint bans module mocks); null removes it. */
export function __setSettleHook(fn) {
  afterSettle = fn ?? (() => {});
}

/** Hippo arms only: SessionEnd runs capture and sleep in a background worker, so let it finish before the next turn reads the store. */
export async function settle(ctx, run, cell, when) {
  if (!HIPPO_ARMS.has(run.arm)) return;
  await sleep(ctx.settleMs);
  fs.appendFileSync(path.join(run.dirs.root, 'settle.log'), `${cell} ${when}\n`);
  afterSettle(run, cell, when);
}
