import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authCreateHookKey } from '../../dist/api/auth/hook-key.js';
import { cliApiContext } from '../../dist/surface/cli/api-context.js';
import { registerWorkspace } from '../../dist/host/workspace-registry.js';

const USAGE =
  'usage: node benchmarks/speed/http-prompt-hook.mjs <stores dir> [steady turns]\n' +
  '  <stores dir> holds global/.hippo/hippo.db and project/.hippo/hippo.db, copies made with VACUUM INTO.\n' +
  '  The script copies them again into a temp folder, so the given copies stay as they are. Run `npm run build` first.';
const BIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'hippo.js');
const HOOK_ARGS = ['context', '--pinned-only', '--format', 'additional-context'];
const MEMORY_HEADING = '## Project Memory';
const RECALL_HEADING = '## Prompt-Relevant Memory';
const PROMPT = 'how do I run the tests for the http server before I push';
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
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const url = new Promise((ready, failed) => {
    child.once('close', (code) => failed(new Error(`hippo serve exited ${code}: ${stdout} ${stderr}`)));
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const listening = /listening on (\S+) /.exec(stdout)?.[1];
      if (listening !== undefined && stdout.includes('press Ctrl+C to stop')) ready(listening);
    });
  });
  return { child, url };
}

const RECALL_OFF = { 'x-claude-hippo-recall': 'off' };

async function post(url, key, body, extra = {}) {
  const started = performance.now();
  const res = await fetch(`${url}/v1/context/prompt`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...extra },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const ms = performance.now() - started;
  if (res.status === 204) return { ms, status: 204, context: '' };
  if (res.status !== 200) throw new Error(`POST /v1/context/prompt answered ${res.status}: ${text}`);
  return { ms, status: 200, context: JSON.parse(text).hookSpecificOutput.additionalContext };
}

function spread(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  return { n: sorted.length, median: Number(at(0.5).toFixed(1)), p90: Number(at(0.9).toFixed(1)) };
}

async function turns(url, key, run, sessionOf, count, extra = {}) {
  const samples = [];
  for (let i = 0; i < count; i++) {
    const body = {
      session_id: sessionOf(i),
      cwd: run.project,
      prompt: `${PROMPT} (${i})`,
      hook_event_name: 'UserPromptSubmit',
    };
    samples.push((await post(url, key, body, extra)).ms);
  }
  return spread(samples);
}

async function main() {
  const [storesDir, steadyArg = '60'] = process.argv.slice(2);
  if (!storesDir) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }
  const run = copies(resolve(storesDir));
  process.env.HIPPO_HOME = run.home;
  registerWorkspace(run.home, run.project);
  const ctx = cliApiContext(run.home, 'default');
  const { plaintext: key } = await authCreateHookKey(ctx, { label: 'http-prompt-hook bench' });
  await ctx.store.close?.();
  const first = { session_id: 'bench-first', cwd: run.project, prompt: PROMPT, hook_event_name: 'UserPromptSubmit' };
  const cliStarted = performance.now();
  const expected = pythonHookText(run, { ...first, session_id: 'bench-cli' });
  const cliHookMs = performance.now() - cliStarted;
  const server = startServer(run);
  try {
    const url = await server.url;
    const firstTurn = await post(url, key, first);
    const parity = firstTurn.context === expected;
    if (!parity) {
      process.stderr.write(`parity failed\n--- CLI hook path\n${expected}\n--- route\n${firstTurn.context}\n`);
      process.exitCode = 1;
      return;
    }
    const steady = await turns(url, key, run, () => 'bench-steady', Number(steadyArg));
    const fresh = await turns(
      url,
      key,
      run,
      (i) => `bench-fresh-${i}`,
      Math.max(10, Math.floor(Number(steadyArg) / 3)),
    );
    const recallOff = await turns(url, key, run, () => 'bench-recall-off', Number(steadyArg), RECALL_OFF);
    const result = {
      parity,
      contextChars: expected.length,
      cliHookMs: Number(cliHookMs.toFixed(1)),
      firstTurnMs: Number(firstTurn.ms.toFixed(1)),
      steady,
      fresh,
      recallOff,
    };
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    if (server.child.exitCode === null && server.child.signalCode === null) {
      const exited = new Promise((done) => server.child.once('exit', done));
      server.child.kill();
      await exited;
    }
    rmSync(run.work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

await main();
