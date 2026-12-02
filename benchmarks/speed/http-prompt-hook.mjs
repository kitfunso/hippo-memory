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
  'usage: node benchmarks/speed/http-prompt-hook.mjs <stores dir> [steady turns] [--record <file>] [--prompts <file>]\n' +
  '  <stores dir> holds global/.hippo/hippo.db and project/.hippo/hippo.db, copies made with VACUUM INTO.\n' +
  '  The script copies them again into a temp folder, so the given copies stay as they are. Run `npm run build` first.\n' +
  '  Each turn sends a prompt with its own set of search words. --prompts reads the list from the `prompts` field of\n' +
  "  a file, such as another run's --record file, so two builds see the same session history; without it this\n" +
  "  checkout's build makes the list. --record writes the prompts, each turn (status, reply hash, ms) and the ledger\n" +
  '  rows for http-prompt-hook-pairs.mjs to compare.';
const BIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'hippo.js');
const HOOK_ARGS = ['context', '--pinned-only', '--format', 'additional-context'];
const MEMORY_HEADING = '## Project Memory';
const RECALL_HEADING = '## Prompt-Relevant Memory';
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
const LATE_RECALL = 'prompt recall missed its deadline';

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
    HIPPO_LOG_FORMAT: 'json',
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

function pythonHookText(run, body) {
  const block = hippoHook(run, '', body.session_id);
  const cut = block.indexOf(MEMORY_HEADING);
  const staticText = cut > 0 ? block.slice(cut) : block;
  const recalled = hippoHook(run, JSON.stringify(body), body.session_id);
  const recallCut = recalled.indexOf(RECALL_HEADING);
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
  const requestId = res.headers.get('x-request-id');
  return { ms, status: res.status, bytes: Buffer.byteLength(text), sha, context, requestId };
}

function spread(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  return { n: sorted.length, median: Number(at(0.5).toFixed(1)), p90: Number(at(0.9).toFixed(1)) };
}

function answered({ status }) {
  return status === 200 || status === 204;
}

function turnRecord(phase, i, { ms, status, bytes, sha, requestId }) {
  return { phase, i, status, bytes, sha, ms: Number(ms.toFixed(2)), requestId };
}

async function turns(url, key, run, phase) {
  const records = [];
  for (const [i, prompt] of phase.prompts.entries()) {
    const body = { session_id: phase.sessionOf(i), cwd: run.project, prompt, hook_event_name: 'UserPromptSubmit' };
    records.push(turnRecord(phase.name, i, await post(url, key, body, phase.headers)));
  }
  return records;
}

async function measure(url, key, run, prompts) {
  const phases = [
    { name: 'steady', prompts: prompts.steady, sessionOf: () => 'bench-steady' },
    { name: 'fresh', prompts: prompts.fresh, sessionOf: (i) => `bench-fresh-${i}` },
    { name: 'recall-off', prompts: prompts.recallOff, sessionOf: () => 'bench-recall-off', headers: RECALL_OFF },
  ];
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

function serverLog(stderr) {
  return stderr
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));
}

function lateRecalls(log) {
  return new Set(log.filter((line) => line.msg?.startsWith(LATE_RECALL)).map((line) => line.requestId));
}

function usage(problem) {
  process.stderr.write(`${problem === undefined ? '' : `${problem}\n`}${USAGE}\n`);
  process.exit(2);
}

function argsOf(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--record' && argv[i] !== '--prompts') rest.push(argv[i]);
    else if (i + 1 === argv.length) usage(`${argv[i]} needs a file`);
    else flags[argv[i].slice(2)] = argv[++i];
  }
  const [storesDir, steadyArg = '60'] = rest;
  return { storesDir, steady: Number(steadyArg), file: flags.record, promptsFile: flags.prompts };
}

async function promptsOf(promptsFile, steady) {
  if (promptsFile !== undefined) return JSON.parse(readFileSync(promptsFile, 'utf8')).prompts;
  const { benchPrompts } = await import('./http-prompt-hook-prompts.mjs');
  return benchPrompts(steady);
}

function recallBudget() {
  return envPromptRecallMs() ?? PROMPT_RECALL_MS;
}

function overBudget(record, budgetMs) {
  return record.phase !== 'recall-off' && record.ms >= budgetMs;
}

function comparable(record, lateIds) {
  return answered(record) && !lateIds.has(record.requestId);
}

function summary(records, expected, cliHookMs, log) {
  const failedTurns = records.filter((r) => !answered(r)).length;
  const recallFailed = log.filter((line) => line.msg?.startsWith(FAILED_RECALL)).length;
  const lateIds = lateRecalls(log);
  const recallLate = records.filter((r) => lateIds.has(r.requestId)).length;
  const recallBudgetMs = recallBudget();
  const recallOverBudget = records.filter((r) => overBudget(r, recallBudgetMs)).length;
  const by = (phase) => spread(records.filter((r) => r.phase === phase).map((r) => r.ms));
  const first = records.find((r) => r.phase === 'first');
  return {
    parity: comparable(first, lateIds),
    contextChars: expected.length,
    cliHookMs: Number(cliHookMs.toFixed(1)),
    firstTurnMs: Number(first.ms.toFixed(1)),
    steady: by('steady'),
    fresh: by('fresh'),
    recallOff: by('recall-off'),
    failedTurns,
    recallFailed,
    recallLate,
    recallBudgetMs,
    recallOverBudget,
    void: failedTurns > 0 || recallFailed > 0 || recallLate > 0 || recallOverBudget > 0,
  };
}

async function prepared(storesDir) {
  const run = copies(resolve(storesDir));
  process.env.HIPPO_HOME = run.home;
  registerWorkspace(run.home, run.project);
  const ctx = cliApiContext(run.home, 'default');
  const { plaintext: key } = await authCreateHookKey(ctx, { label: 'http-prompt-hook bench' });
  await ctx.store.close?.();
  return { run, key };
}

async function main() {
  const { storesDir, steady, file, promptsFile } = argsOf(process.argv.slice(2));
  if (!storesDir) usage();
  const prompts = await promptsOf(promptsFile, steady);
  const { run, key } = await prepared(storesDir);
  const first = {
    session_id: 'bench-first',
    cwd: run.project,
    prompt: prompts.first,
    hook_event_name: 'UserPromptSubmit',
  };
  const cliStarted = performance.now();
  const expected = pythonHookText(run, { ...first, session_id: 'bench-cli' });
  const cliHookMs = performance.now() - cliStarted;
  const server = startServer(run);
  try {
    const url = await server.url;
    const firstTurn = await post(url, key, first);
    const records = [turnRecord('first', 0, firstTurn), ...(await measure(url, key, run, prompts))];
    await stopServer(server);
    const log = serverLog(server.out.stderr);
    if (comparable(records[0], lateRecalls(log)) && firstTurn.context !== expected) {
      process.stderr.write(`parity failed\n--- CLI hook path\n${expected}\n--- route\n${firstTurn.context}\n`);
      process.exitCode = 1;
      return;
    }
    const result = summary(records, expected, cliHookMs, log);
    if (file) {
      const labels = new Map();
      const ledger = {
        project: ledgerDump(join(run.project, '.hippo', 'hippo.db'), labels),
        global: ledgerDump(join(run.home, 'hippo.db'), labels),
      };
      writeFileSync(file, JSON.stringify({ result, prompts, turns: records, ledger }));
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await stopServer(server);
    rmSync(run.work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

await main();
