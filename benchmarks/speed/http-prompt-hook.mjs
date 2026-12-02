import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { authCreateHookKey } from '../../dist/api/auth/hook-key.js';
import { promptSearchTerms } from '../../dist/base/rank/prompt-recall.js';
import { cliApiContext } from '../../dist/surface/cli/api-context.js';
import { registerWorkspace } from '../../dist/host/workspace-registry.js';

const USAGE =
  'usage: node benchmarks/speed/http-prompt-hook.mjs <stores dir> [steady turns] [--record <file>]\n' +
  '  <stores dir> holds global/.hippo/hippo.db and project/.hippo/hippo.db, copies made with VACUUM INTO.\n' +
  '  The script copies them again into a temp folder, so the given copies stay as they are. Run `npm run build` first.\n' +
  '  Each turn sends a prompt with its own set of search words; the list is the same on every run, so two builds\n' +
  '  see the same session history. --record writes each turn (status, reply hash, ms) and the ledger rows for\n' +
  '  http-prompt-hook-pairs.mjs to compare.';
const BIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'hippo.js');
const HOOK_ARGS = ['context', '--pinned-only', '--format', 'additional-context'];
const MEMORY_HEADING = '## Project Memory';
const RECALL_HEADING = '## Prompt-Relevant Memory';
const PROMPT = 'how do I run the tests for the http server before I push';
const ASKS = ['how do I', 'what breaks when we', 'why does it fail to', 'where should we', 'who owns the step to'];
const VERBS = ['run', 'deploy', 'release', 'migrate', 'rollback', 'review', 'profile', 'index', 'backup', 'rotate'];
const THINGS = [
  'tests',
  'schema',
  'ledger',
  'worker',
  'server',
  'cache',
  'website',
  'benchmark',
  'pricing',
  'install',
  'hooks',
  'sleep',
  'vectors',
  'tenant',
  'audit',
  'dashboard',
  'grant',
  'paper',
  'extension',
  'windows',
];
const WHENS = ['before push', 'after merge', 'on windows', 'in ci', 'for the release', 'under load'];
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
const DELIVERY_ON = `${JSON.stringify({ deliveryLedger: { enabled: true } })}
`;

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
  const url = new Promise((ready, failed) => {
    child.once('close', (code) => failed(new Error(`hippo serve exited ${code}: ${out.stdout} ${out.stderr}`)));
    child.stdout.on('data', (chunk) => {
      out.stdout += chunk.toString('utf8');
      const listening = /listening on (\S+) /.exec(out.stdout)?.[1];
      if (listening !== undefined && out.stdout.includes('press Ctrl+C to stop')) ready(listening);
    });
  });
  return { child, url, out };
}

async function stopServer(server) {
  if (server.child.exitCode !== null || server.child.signalCode !== null) return;
  const exited = new Promise((done) => server.child.once('exit', done));
  server.child.kill();
  await exited;
}

function distinctPrompts(count) {
  const seen = new Set([promptSearchTerms(PROMPT).sort().join(' ')]);
  const prompts = [];
  for (let i = 0; prompts.length < count && i < count * 50; i++) {
    const ask = ASKS[i % ASKS.length];
    const verb = VERBS[Math.floor(i / ASKS.length) % VERBS.length];
    const thing = THINGS[(i * 7) % THINGS.length];
    const other = THINGS[(i * 3 + 5) % THINGS.length];
    const prompt = `${ask} ${verb} the ${thing} and ${other} ${WHENS[i % WHENS.length]}`;
    const terms = promptSearchTerms(prompt).sort().join(' ');
    if (seen.has(terms)) continue;
    seen.add(terms);
    prompts.push(prompt);
  }
  if (prompts.length < count) throw new Error(`only ${prompts.length} distinct prompts for ${count} turns`);
  return prompts;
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
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  return { n: sorted.length, median: Number(at(0.5).toFixed(1)), p90: Number(at(0.9).toFixed(1)) };
}

async function turns(url, key, run, phase) {
  const records = [];
  for (const [i, prompt] of phase.prompts.entries()) {
    const body = { session_id: phase.sessionOf(i), cwd: run.project, prompt, hook_event_name: 'UserPromptSubmit' };
    const { ms, status, bytes, sha } = await post(url, key, body, phase.headers);
    records.push({ phase: phase.name, i, status, bytes, sha, ms: Number(ms.toFixed(2)) });
  }
  return records;
}

async function measure(url, key, run, steady) {
  const fresh = Math.max(10, Math.floor(steady / 3));
  const prompts = distinctPrompts(steady * 2 + fresh);
  const phases = [
    { name: 'steady', prompts: prompts.slice(0, steady), sessionOf: () => 'bench-steady' },
    { name: 'fresh', prompts: prompts.slice(steady * 2), sessionOf: (i) => `bench-fresh-${i}` },
    {
      name: 'recall-off',
      prompts: prompts.slice(steady, steady * 2),
      sessionOf: () => 'bench-recall-off',
      headers: RECALL_OFF,
    },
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

function recallFailures(stderr) {
  return stderr.split('\n').filter((line) => /prompt recall failed|recall.*(late|deadline|paus)/i.test(line)).length;
}

function argsOf(argv) {
  const at = argv.indexOf('--record');
  const file = at >= 0 ? argv[at + 1] : undefined;
  const rest = at >= 0 ? argv.filter((_, i) => i !== at && i !== at + 1) : argv;
  const [storesDir, steadyArg = '60'] = rest;
  return { storesDir, steady: Number(steadyArg), file };
}

function summary(records, firstTurn, expected, cliHookMs, stderr) {
  const failedTurns = records.filter((r) => r.status !== 200 && r.status !== 204).length;
  const recallFailed = recallFailures(stderr);
  const by = (phase) => spread(records.filter((r) => r.phase === phase).map((r) => r.ms));
  return {
    parity: true,
    contextChars: expected.length,
    cliHookMs: Number(cliHookMs.toFixed(1)),
    firstTurnMs: Number(firstTurn.ms.toFixed(1)),
    steady: by('steady'),
    fresh: by('fresh'),
    recallOff: by('recall-off'),
    failedTurns,
    recallFailed,
    void: failedTurns > 0 || recallFailed > 0,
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
  const { storesDir, steady, file } = argsOf(process.argv.slice(2));
  if (!storesDir) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  const { run, key } = await prepared(storesDir);
  const first = { session_id: 'bench-first', cwd: run.project, prompt: PROMPT, hook_event_name: 'UserPromptSubmit' };
  const cliStarted = performance.now();
  const expected = pythonHookText(run, { ...first, session_id: 'bench-cli' });
  const cliHookMs = performance.now() - cliStarted;
  const server = startServer(run);
  try {
    const url = await server.url;
    const firstTurn = await post(url, key, first);
    if (firstTurn.context !== expected) {
      process.stderr.write(`parity failed\n--- CLI hook path\n${expected}\n--- route\n${firstTurn.context}\n`);
      process.exitCode = 1;
      return;
    }
    const records = await measure(url, key, run, steady);
    await stopServer(server);
    const result = summary(records, firstTurn, expected, cliHookMs, server.out.stderr);
    if (file) {
      const { status, bytes, sha, ms } = firstTurn;
      const labels = new Map();
      const ledger = {
        project: ledgerDump(join(run.project, '.hippo', 'hippo.db'), labels),
        global: ledgerDump(join(run.home, 'hippo.db'), labels),
      };
      const firstRecord = { phase: 'first', i: 0, status, bytes, sha, ms: Number(ms.toFixed(2)) };
      writeFileSync(file, JSON.stringify({ result, turns: [firstRecord, ...records], ledger }));
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await stopServer(server);
    rmSync(run.work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

await main();
