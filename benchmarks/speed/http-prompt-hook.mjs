import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { authCreateHookKey } from '../../dist/api/auth/hook-key.js';
import { PROMPT_RECALL_MS } from '../../dist/api/claude-hook.js';
import { envPromptRecallMs } from '../../dist/base/util/env.js';
import { cliApiContext } from '../../dist/surface/cli/api-context.js';
import { registerWorkspace } from '../../dist/host/workspace-registry.js';

const USAGE =
  'usage: node benchmarks/speed/http-prompt-hook.mjs <stores dir> [steady turns] [--step parity|time]\n' +
  '  [--parity <file>] [--record <file>] [--prompts <file>]\n' +
  '  <stores dir> holds global/.hippo/hippo.db and project/.hippo/hippo.db, copies made with VACUUM INTO.\n' +
  '  The script copies them again into a temp folder for the CLI and for each server, so the given copies stay as\n' +
  '  they are. Run `npm run build` first. The parity step runs the CLI hook path on the first prompt, then starts\n' +
  '  the server with the recall and request deadlines lifted, compares its first reply with the CLI text, sends the\n' +
  '  other recall turns and prints which turns carried a recall block, with a hash of the prompts; a mismatch, a\n' +
  '  failed turn or a "prompt recall failed" server line exits 1. A recall block is the section that starts with the\n' +
  '  rendered "## Prompt-Relevant Memory (N entries, T tokens)" line after a blank line, followed by a blank line and\n' +
  "  an item line. The time step sends every turn under the build's own deadlines and checks no reply text. It voids\n" +
  '  the run when a turn failed, when a recall turn lacks the recall block it carried in the parity step, when a\n' +
  '  recall failed, or when a recall turn took the whole recall budget. --step time reads the parity step output\n' +
  '  from --parity and exits 2 when that output was made for other prompts. Without --step the script runs the\n' +
  '  parity step, then the time step.\n' +
  '  Each turn sends a prompt with its own set of search words. --prompts reads the list from the `prompts` field of\n' +
  "  a file, such as another run's --record file, so two builds see the same session history; without it this\n" +
  "  checkout's build makes the list. --record writes the prompts, each turn (status, reply hash, ms) and the ledger\n" +
  '  rows for http-prompt-hook-pairs.mjs to compare.';
const BIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'hippo.js');
const HOOK_ARGS = ['context', '--pinned-only', '--format', 'additional-context'];
const MEMORY_HEADING = '## Project Memory';
const RECALL_HEADER = /^## Prompt-Relevant Memory \(\d+ entries, \d+ tokens\)$/;
const RECALL_ITEM = '- **[';
const SESSION_VARS = [
  'HIPPO_TENANT',
  'HIPPO_SCOPE',
  'GSTACK_SKILL',
  'OPENCLAW_SKILL',
  'HIPPO_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'HIPPO_API_KEY',
  'HIPPO_REQUIRE_SERVER',
  'HIPPO_READ_ONLY',
  'CLAUDE_HIPPO_RECALL',
  'CLAUDE_HIPPO_DEDUPE',
];
const RECALL_OFF = { 'x-claude-hippo-recall': 'off' };
const UNSTABLE_COLUMN = /^(id|ts|at|created.*|.*_at|.*_ms)$/;
const STORE_PATH_COLUMN = 'store_hash';
const DELIVERY_ON = `${JSON.stringify({ deliveryLedger: { enabled: true } })}\n`;
const FAILED_RECALL = 'prompt recall failed';
const LIFTED_DEADLINES = { HIPPO_PROMPT_RECALL_MS: '600000', HIPPO_REQUEST_DEADLINE_MS: '0' };
const VALUE_FLAGS = ['--record', '--prompts', '--step', '--parity'];
const COUNT = /^[1-9]\d*$/;
const STEPS = ['parity', 'time'];

function copies(storesDir) {
  const work = mkdtempSync(join(tmpdir(), 'hippo-http-hook-bench-'));
  const globalDir = join(work, 'global');
  const home = join(globalDir, '.hippo');
  const project = join(work, 'project');
  const user = join(work, 'user');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(project, '.hippo'), { recursive: true });
  mkdirSync(user);
  copyFileSync(join(storesDir, 'global', '.hippo', 'hippo.db'), join(home, 'hippo.db'));
  copyFileSync(join(storesDir, 'project', '.hippo', 'hippo.db'), join(project, '.hippo', 'hippo.db'));
  writeFileSync(join(home, 'config.json'), DELIVERY_ON);
  writeFileSync(join(project, '.hippo', 'config.json'), DELIVERY_ON);
  const kept = Object.entries(process.env).filter(([name]) => !SESSION_VARS.includes(name.toUpperCase()));
  const env = {
    ...Object.fromEntries(kept),
    HIPPO_HOME: home,
    HOME: user,
    USERPROFILE: user,
    APPDATA: join(user, 'AppData', 'Roaming'),
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
    HIPPO_SKIP_SCHEDULE: '1',
    HIPPO_V1_RPS: '0',
    HIPPO_CALLER_RPS: '0',
    HIPPO_LOG: 'warn',
  };
  return { work, globalDir, home, project, env };
}

function contextText(stdout) {
  const out = stdout.trim();
  if (out === '') return '';
  return JSON.parse(out).hookSpecificOutput?.additionalContext ?? '';
}

function hippoHook(run, input, session) {
  const env = { ...run.env, CLAUDE_CODE_SESSION_ID: session };
  const ran = spawnSync(process.execPath, [BIN, ...HOOK_ARGS], { cwd: run.project, env, input, encoding: 'utf8' });
  if (ran.status !== 0) throw new Error(`hippo context exited ${ran.status}: ${ran.stderr}`);
  return contextText(ran.stdout);
}

function recallSectionAt(text) {
  const lines = text.split('\n');
  const at = lines.findLastIndex((line) => RECALL_HEADER.test(line));
  if (at < 0) return -1;
  const opens = at === 0 || lines[at - 1] === '';
  const listed = lines[at + 1] === '' && (lines[at + 2] ?? '').startsWith(RECALL_ITEM);
  if (!opens || !listed) return -1;
  return at === 0 ? 0 : lines.slice(0, at).join('\n').length + 1;
}

function pythonHookText(run, body) {
  const block = hippoHook(run, '', body.session_id);
  const cut = block.indexOf(MEMORY_HEADING);
  const staticText = cut > 0 ? block.slice(cut) : block;
  const recalled = hippoHook(run, JSON.stringify(body), body.session_id);
  const recallCut = recallSectionAt(recalled);
  const recallText = recallCut >= 0 ? recalled.slice(recallCut).trim() : '';
  if (!recallText) return staticText;
  return staticText ? `${staticText}\n\n${recallText}` : recallText;
}

function startServer(run) {
  const child = spawn(process.execPath, [BIN, 'serve', '--port', '0'], {
    cwd: run.globalDir,
    env: run.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const out = { stdout: '', stderr: '' };
  child.stderr.on('data', (chunk) => {
    out.stderr += chunk.toString('utf8');
  });
  const closed = new Promise((done) => child.once('close', done));
  const url = new Promise((ready, failed) => {
    child.once('close', (code) => failed(new Error(`hippo serve exited ${code}: ${out.stdout} ${out.stderr}`)));
    child.stdout.on('data', (chunk) => {
      out.stdout += chunk.toString('utf8');
      const listening = /listening on (\S+) /.exec(out.stdout)?.[1];
      if (listening !== undefined && out.stdout.includes('press Ctrl+C to stop')) ready(listening);
    });
  });
  return { child, url, out, closed };
}

async function stopServer(server) {
  if (server.child.exitCode === null && server.child.signalCode === null) server.child.kill();
  await server.closed;
}

async function post(url, key, body, extra = {}) {
  const started = performance.now();
  const res = await fetch(`${url}/v1/context/prompt`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...extra },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const ms = performance.now() - started;
  const sha = createHash('sha256').update(text).digest('hex').slice(0, 16);
  const context = res.status === 200 ? JSON.parse(text).hookSpecificOutput.additionalContext : '';
  return { ms, status: res.status, bytes: Buffer.byteLength(text), sha, context };
}

function spread(samples) {
  if (samples.length === 0) return { n: 0, median: null, p90: null };
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  return { n: sorted.length, median: Number(at(0.5).toFixed(1)), p90: Number(at(0.9).toFixed(1)) };
}

function answered({ status }) {
  return status === 200 || status === 204;
}

function turnRecord(phase, i, { ms, status, bytes, sha, context }) {
  return { phase, i, status, bytes, sha, recalled: recallSectionAt(context) >= 0, ms: Number(ms.toFixed(2)) };
}

function turnKey({ phase, i }) {
  return `${phase}:${i}`;
}

async function turns(url, key, run, phase) {
  const records = [];
  for (const [i, prompt] of phase.prompts.entries()) {
    const body = { session_id: phase.sessionOf(i), cwd: run.project, prompt, hook_event_name: 'UserPromptSubmit' };
    records.push(turnRecord(phase.name, i, await post(url, key, body, phase.headers)));
  }
  return records;
}

function laterPhases(prompts) {
  return [
    { name: 'steady', prompts: prompts.steady, sessionOf: () => 'bench-steady' },
    { name: 'fresh', prompts: prompts.fresh, sessionOf: (i) => `bench-fresh-${i}` },
    { name: 'recall-off', prompts: prompts.recallOff, sessionOf: () => 'bench-recall-off', headers: RECALL_OFF },
  ];
}

async function measure(url, key, run, phases) {
  const records = [];
  for (const phase of phases) records.push(...(await turns(url, key, run, phase)));
  return records;
}

function storeLabel(labels, hash) {
  if (hash === null) return null;
  if (!labels.has(hash)) labels.set(hash, `store-${labels.size}`);
  return labels.get(hash);
}

function ledgerDump(dbFile, labels) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const listed =
      "SELECT name FROM sqlite_master WHERE type = 'table' AND (name = 'token_ledger' OR name LIKE 'delivery%')";
    const tables = db
      .prepare(listed)
      .all()
      .map((r) => r.name)
      .sort();
    return Object.fromEntries(
      tables.map((table) => {
        const info = db.prepare(`PRAGMA table_info(${table})`).all();
        const cols = info.map((c) => c.name);
        const kept = cols.filter((c) => !UNSTABLE_COLUMN.test(c));
        const keys = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
        const order = keys.length > 0 ? keys.map((c) => c.name).join(', ') : kept.join(', ');
        const rows = db.prepare(`SELECT ${kept.join(', ')} FROM ${table} ORDER BY ${order}`).all();
        const cell = (r, c) => (c === STORE_PATH_COLUMN ? storeLabel(labels, r[c]) : r[c]);
        return [table, rows.map((r) => kept.map((c) => cell(r, c)))];
      }),
    );
  } finally {
    db.close();
  }
}

function usage(problem) {
  process.stderr.write(`${problem === undefined ? '' : `${problem}\n`}${USAGE}\n`);
  process.exit(2);
}

function argsOf(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!VALUE_FLAGS.includes(arg)) rest.push(arg);
    else if (i + 1 === argv.length || argv[i + 1].startsWith('--')) usage(`${arg} needs a value`);
    else flags[arg.slice(2)] = argv[++i];
  }
  if (flags.step !== undefined && !STEPS.includes(flags.step)) usage('--step takes parity or time');
  if ((flags.step === 'time') !== (flags.parity !== undefined)) usage('--step time and --parity <file> go together');
  const [storesDir, steadyArg = '60'] = rest;
  if (!COUNT.test(steadyArg)) usage('steady turns must be a positive integer');
  return {
    storesDir,
    steady: Number(steadyArg),
    step: flags.step,
    file: flags.record,
    promptsFile: flags.prompts,
    parityFile: flags.parity,
  };
}

function workloadOf(prompts) {
  const ordered = [prompts.first, prompts.steady, prompts.fresh, prompts.recallOff];
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex').slice(0, 16);
}

function recalledTurnsOf(parityFile, prompts) {
  const { recalledTurns, workload } = JSON.parse(readFileSync(parityFile, 'utf8'));
  if (!Array.isArray(recalledTurns)) usage(`${parityFile} holds no recalledTurns list from a parity step`);
  if (workload !== workloadOf(prompts)) {
    usage(`${parityFile} was made for another workload: its prompts or steady turns differ from this run's`);
  }
  return recalledTurns;
}

async function promptsOf(promptsFile, steady) {
  if (promptsFile !== undefined) return JSON.parse(readFileSync(promptsFile, 'utf8')).prompts;
  const { benchPrompts } = await import('./http-prompt-hook-prompts.mjs');
  return benchPrompts(steady);
}

function recallBudget() {
  return envPromptRecallMs() ?? PROMPT_RECALL_MS;
}

function late(record, budgetMs) {
  return record.phase !== 'recall-off' && record.ms >= budgetMs;
}

function failedRecalls(stderr) {
  return stderr.split('\n').filter((line) => line.includes(FAILED_RECALL)).length;
}

function summary(records, stderr, recalledTurns) {
  const failedTurns = records.filter((r) => !answered(r)).length;
  const recalledBefore = new Set(recalledTurns);
  const recallMissing = records.filter((r) => recalledBefore.has(turnKey(r)) && !r.recalled).length;
  const recallFailed = failedRecalls(stderr);
  const recallBudgetMs = recallBudget();
  const recallLate = records.filter((r) => late(r, recallBudgetMs)).length;
  const by = (phase) => spread(records.filter((r) => r.phase === phase).map((r) => r.ms));
  const first = records.find((r) => r.phase === 'first');
  return {
    firstTurnMs: Number(first.ms.toFixed(1)),
    steady: by('steady'),
    fresh: by('fresh'),
    recallOff: by('recall-off'),
    failedTurns,
    recallMissing,
    recallFailed,
    recallBudgetMs,
    recallLate,
    void: failedTurns > 0 || recallMissing > 0 || recallFailed > 0 || recallLate > 0,
  };
}

function registered(storesDir, extraEnv = {}) {
  const copied = copies(resolve(storesDir));
  const run = { ...copied, env: { ...copied.env, ...extraEnv } };
  registerWorkspace(run.home, run.project);
  return run;
}

function removeCopies(run) {
  rmSync(run.work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

async function prepared(storesDir, extraEnv) {
  const run = registered(storesDir, extraEnv);
  process.env.HIPPO_HOME = run.home;
  const ctx = cliApiContext(run.home, 'default');
  const { plaintext: key } = await authCreateHookKey(ctx, { label: 'http-prompt-hook bench' });
  await ctx.store.close?.();
  return { run, key };
}

function firstPrompt(run, prompts) {
  return { session_id: 'bench-first', cwd: run.project, prompt: prompts.first, hook_event_name: 'UserPromptSubmit' };
}

async function onServer(storesDir, extraEnv, work) {
  const { run, key } = await prepared(storesDir, extraEnv);
  const server = startServer(run);
  try {
    return await work(run, key, server);
  } finally {
    await stopServer(server);
    removeCopies(run);
  }
}

function cliHook(storesDir, prompts) {
  const run = registered(storesDir);
  try {
    const started = performance.now();
    const text = pythonHookText(run, { ...firstPrompt(run, prompts), session_id: 'bench-cli' });
    return { text, ms: performance.now() - started };
  } finally {
    removeCopies(run);
  }
}

function parityStep(storesDir, prompts) {
  const cli = cliHook(storesDir, prompts);
  return onServer(storesDir, LIFTED_DEADLINES, async (run, key, server) => {
    const url = await server.url;
    const reply = await post(url, key, firstPrompt(run, prompts));
    if (!answered(reply) || reply.context !== cli.text) {
      process.stderr.write(
        `parity failed (status ${reply.status})\n--- CLI hook path\n${cli.text}\n--- route\n${reply.context}\n`,
      );
      return null;
    }
    const recallOn = laterPhases(prompts).filter((phase) => phase.headers === undefined);
    const records = [turnRecord('first', 0, reply), ...(await measure(url, key, run, recallOn))];
    const failed = records.find((r) => !answered(r));
    if (failed !== undefined) {
      process.stderr.write(
        `parity failed: turn ${turnKey(failed)} answered ${failed.status} with the deadlines lifted\n`,
      );
      return null;
    }
    await stopServer(server);
    if (failedRecalls(server.out.stderr) > 0) {
      process.stderr.write(
        `parity failed: the server logged "${FAILED_RECALL}" with the deadlines lifted, so its recall blocks are no ` +
          `baseline\n${server.out.stderr}`,
      );
      return null;
    }
    return {
      parity: true,
      contextChars: cli.text.length,
      cliHookMs: Number(cli.ms.toFixed(1)),
      workload: workloadOf(prompts),
      recalledTurns: records.filter((r) => r.recalled).map(turnKey),
    };
  });
}

function timeStep(storesDir, prompts, file, recalledTurns) {
  return onServer(storesDir, {}, async (run, key, server) => {
    const url = await server.url;
    const firstTurn = await post(url, key, firstPrompt(run, prompts));
    const records = [turnRecord('first', 0, firstTurn), ...(await measure(url, key, run, laterPhases(prompts)))];
    await stopServer(server);
    const result = summary(records, server.out.stderr, recalledTurns);
    if (file) {
      const labels = new Map();
      const ledger = {
        project: ledgerDump(join(run.project, '.hippo', 'hippo.db'), labels),
        global: ledgerDump(join(run.home, 'hippo.db'), labels),
      };
      writeFileSync(file, JSON.stringify({ result, prompts, turns: records, ledger }));
    }
    return result;
  });
}

function printed(result) {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function main() {
  const { storesDir, steady, step, file, promptsFile, parityFile } = argsOf(process.argv.slice(2));
  if (!storesDir) usage();
  const prompts = await promptsOf(promptsFile, steady);
  if (step === 'time') {
    printed(await timeStep(storesDir, prompts, file, recalledTurnsOf(parityFile, prompts)));
    return;
  }
  const parity = await parityStep(storesDir, prompts);
  if (parity === null) {
    process.exitCode = 1;
    return;
  }
  printed(
    step === 'parity' ? parity : { ...parity, ...(await timeStep(storesDir, prompts, file, parity.recalledTurns)) },
  );
}

await main();
