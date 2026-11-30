#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_BIN = path.resolve(HERE, '..', '..', 'bin', 'hippo.js');
const FLOOR = 'bare';
const USAGE = `Usage: node benchmarks/speed/cli-start.mjs [options] [--cmd "<args>" ...] [-- <hippo args>]
  --arm <label>=<bin.js>    time \`node <bin.js> <args>\`; repeat for each arm (default: local=this checkout's bin/hippo.js)
  --arm <label>=installed   the global \`hippo\`, resolved from its npm shim to its bin script, so it runs the same way
  --floor                   add the arm "${FLOOR}": \`node -e ""\`, the cost of starting node alone
  --runs <n>                timed runs per arm and command (default 20)
  --cmd "<args>"            a command to time, split on spaces; repeat for several (default: --version)
  --writes                  the commands write: each arm's start state is restored before every timed run
  --source-db <file>        start state: a copy of this hippo.db made with VACUUM INTO over a normal read-only
                            connection. SQLite may leave -shm and -wal files beside a WAL source, so point this
                            at a copy when its folder must stay untouched. A lock or open error stops the run.
  --keep                    keep the temp folder
Every arm runs with its own copy of the start state (HIPPO_HOME and cwd), and gets the same argv unchanged.
One JSON line per arm and command: {"arm","bin","command","writes","runs","median_ms","p90_ms","min_ms","max_ms",
"exit_codes"}.`;

class BenchError extends Error {}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function parseOptions(argv) {
  const opts = { runs: 20, arms: [], floor: false, cmds: [], writes: false, keep: false };
  const takeValue = (i, flag) => argv[i + 1] ?? fail(`${flag} needs a value`);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      const rest = argv.slice(i + 1);
      if (rest.length > 0) opts.cmds.push(rest);
      break;
    }
    if (arg === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else if (arg === '--floor') opts.floor = true;
    else if (arg === '--writes') opts.writes = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--runs') opts.runs = Number(takeValue(i++, arg));
    else if (arg === '--arm') opts.arms.push(parseArm(takeValue(i++, arg)));
    else if (arg === '--cmd') opts.cmds.push(takeValue(i++, arg).split(' ').filter(Boolean));
    else if (arg === '--source-db') opts.sourceDb = path.resolve(takeValue(i++, arg));
    else fail(`unknown option ${arg}\n${USAGE}`);
  }
  if (opts.arms.length === 0) opts.arms.push({ label: 'local', bin: REPO_BIN });
  if (opts.cmds.length === 0) opts.cmds.push(['--version']);
  if (!Number.isInteger(opts.runs) || opts.runs < 1) fail('--runs needs a positive integer');
  const labels = opts.arms.map((arm) => arm.label);
  if (new Set(labels).size !== labels.length || labels.includes(FLOOR)) fail('arm labels must be unique');
  return opts;
}

function parseArm(spec) {
  const cut = spec.indexOf('=');
  if (cut < 1 || cut === spec.length - 1) fail(`--arm takes <label>=<bin.js|installed>, got ${spec}`);
  const label = spec.slice(0, cut);
  const target = spec.slice(cut + 1);
  const bin = target === 'installed' ? resolveInstalledBin() : path.resolve(target);
  if (!existsSync(bin)) fail(`arm ${label}: ${bin} does not exist`);
  return { label, bin };
}

function resolveInstalledBin() {
  const [finder, finderArgs] = process.platform === 'win32' ? ['where.exe', ['$PATH:hippo']] : ['which', ['hippo']];
  const found = spawnSync(finder, finderArgs, { encoding: 'utf8' });
  const shim = found.status === 0 ? found.stdout.split(/\r?\n/).find(Boolean) : undefined;
  if (shim === undefined) fail('--arm installed: no hippo on PATH');
  const linked = realpathSync(shim);
  if (linked.endsWith('.js')) return linked;
  return path.join(path.dirname(shim), 'node_modules', 'hippo-memory', 'bin', 'hippo.js');
}

async function snapshotStore(sourceDb, destFile) {
  const { DatabaseSync } = await import('node:sqlite');
  let source;
  try {
    source = new DatabaseSync(sourceDb, { readOnly: true });
    source.exec(`VACUUM INTO '${destFile.replaceAll("'", "''")}'`);
  } catch (err) {
    throw new BenchError(
      `cannot snapshot ${sourceDb}: ${err.message}. ` +
        'If a writer holds the store, retry when it is idle or snapshot a copy.',
    );
  } finally {
    source?.close();
  }
}

function armState(root, arm) {
  return { home: path.join(root, 'arms', arm.dir, 'home'), cwd: path.join(root, 'arms', arm.dir, 'cwd') };
}

function restore(root, arm) {
  const state = armState(root, arm);
  for (const [name, dir] of [
    ['home', state.home],
    ['cwd', state.cwd],
  ]) {
    rmSync(dir, { recursive: true, force: true });
    cpSync(path.join(root, 'template', name), dir, { recursive: true });
  }
  return state;
}

function timeOnce(arm, args, state) {
  const env = { ...process.env, HIPPO_HOME: state.home, HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
  const argv = arm.label === FLOOR ? ['-e', ''] : [arm.bin, ...args];
  const start = process.hrtime.bigint();
  const result = spawnSync(process.execPath, argv, { env, cwd: state.cwd, stdio: 'ignore' });
  return { ms: Number(process.hrtime.bigint() - start) / 1e6, status: result.status };
}

function quantile(sorted, q) {
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
}

function summarize(arm, args, opts, ms, codes) {
  const sorted = [...ms].sort((a, b) => a - b);
  const round = (n) => Math.round(n * 10) / 10;
  return {
    arm: arm.label,
    bin: arm.label === FLOOR ? null : arm.bin,
    command: args.join(' '),
    writes: opts.writes,
    runs: opts.runs,
    median_ms: round(quantile(sorted, 0.5)),
    p90_ms: round(quantile(sorted, 0.9)),
    min_ms: round(sorted[0]),
    max_ms: round(sorted[sorted.length - 1]),
    exit_codes: [...codes],
  };
}

function measureCommand(args, arms, opts, root) {
  const states = new Map(arms.map((arm) => [arm.label, restore(root, arm)]));
  const samples = new Map(arms.map((arm) => [arm.label, { ms: [], codes: new Set() }]));
  for (const arm of arms) timeOnce(arm, args, states.get(arm.label));
  for (let i = 0; i < opts.runs; i++) {
    for (const arm of arms) {
      const state = opts.writes ? restore(root, arm) : states.get(arm.label);
      const { ms, status } = timeOnce(arm, args, state);
      samples.get(arm.label).ms.push(ms);
      samples.get(arm.label).codes.add(status);
    }
  }
  return arms.map((arm) => summarize(arm, args, opts, samples.get(arm.label).ms, samples.get(arm.label).codes));
}

async function main() {
  const opts = parseOptions(process.argv.slice(2));
  const listed = opts.floor ? [...opts.arms, { label: FLOOR, bin: null }] : opts.arms;
  const arms = listed.map((arm, i) => ({ ...arm, dir: `arm-${i}` }));
  const root = mkdtempSync(path.join(tmpdir(), 'hippo-cli-start-'));
  try {
    for (const name of ['home', 'cwd']) mkdirSync(path.join(root, 'template', name), { recursive: true });
    if (opts.sourceDb) await snapshotStore(opts.sourceDb, path.join(root, 'template', 'home', 'hippo.db'));
    for (const args of opts.cmds) {
      for (const line of measureCommand(args, arms, opts, root)) process.stdout.write(`${JSON.stringify(line)}\n`);
    }
  } catch (err) {
    if (!(err instanceof BenchError)) throw err;
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 2;
  } finally {
    if (!opts.keep) rmSync(root, { recursive: true, force: true });
  }
}

await main();
