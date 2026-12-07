import { spawn } from 'node:child_process';
import { constants, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { benchPrompts } from './http-prompt-hook-prompts.mjs';

const USAGE =
  'usage: node benchmarks/speed/http-prompt-hook-pairs.mjs <base repo> <head repo> <stores dir> [pairs] [steady turns]\n' +
  '  First runs the parity step of http-prompt-hook.mjs once on each built repo: its server runs with the recall\n' +
  '  and request deadlines lifted, a first reply that differs from the CLI hook path stops the bench, and the step\n' +
  '  notes which recall turns carry a recall block. Then it runs the time step on each repo as adjacent pairs in\n' +
  '  balanced order (base-head, head-base, ...), one run at a time, and records the CPU load of each run (Windows\n' +
  '  typeperf). A run is void, and its pair is left out of the medians, when a turn failed (the first turn too), an\n' +
  '  answered turn has no delivery ledger row after 5 s, a recall turn lacks the recall block it carried in that\n' +
  "  build's parity step, a recall failed, or a recall turn took the whole recall budget, the same rule for both\n" +
  '  builds.\n' +
  '  Parity across runs compares every turn (status and reply hash) and the ordered token and delivery ledger rows\n' +
  '  of head against base in each pair; base against base across pairs shows how much differs from timing alone.\n' +
  "  The prompt list is made once, by this checkout's build, and every run reads it, so a change to how a build\n" +
  '  picks search terms cannot give the two builds different prompts. A prompt list that repeats a prompt within one\n' +
  '  session, or an exit 2 from http-prompt-hook.mjs, stops the bench at once with exit 2 and counts no void pair.\n' +
  '  [pairs] and [steady turns] are positive integers.';
const HERE = dirname(fileURLToPath(import.meta.url));
const PHASES = ['steady', 'fresh', 'recallOff'];
const COUNT = /^[1-9]\d*$/;

function loadMeter() {
  if (process.platform !== 'win32') return { stop: async () => null };
  const meter = spawn('typeperf', ['\\Processor(_Total)\\% Processor Time', '-si', '1'], { windowsHide: true });
  const exited = new Promise((done) => {
    meter.once('exit', done);
    meter.once('error', (err) => {
      process.stderr.write(`typeperf did not start (${err.message}), so this run has no CPU load\n`);
      done();
    });
  });
  let csv = '';
  meter.stdout.on('data', (chunk) => {
    csv += chunk.toString('utf8');
  });
  return {
    stop: async () => {
      meter.kill();
      await exited;
      const loads = csv
        .split('\n')
        .map((line) => Number(/"[^"]*","([\d.]+)"/.exec(line)?.[1]))
        .filter((n) => Number.isFinite(n));
      return loads.length === 0 ? null : Number((loads.reduce((a, b) => a + b, 0) / loads.length).toFixed(1));
    },
  };
}

async function runBench(repo, runner, args) {
  const child = spawn(process.execPath, [runner, ...args], {
    cwd: repo,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => {
    out.stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    out.stderr += chunk.toString('utf8');
  });
  const code = await new Promise((done) => child.once('close', done));
  return { code, ...out };
}

function parityFile(work, side) {
  return join(work, `parity-${side}.json`);
}

class BenchUsageError extends Error {}

function checkRan(ran, step, repo) {
  if (ran.code === 2) throw new BenchUsageError(ran.stderr);
  if (ran.code !== 0) throw new Error(`${step} on ${repo} exited ${ran.code}: ${ran.stderr.slice(-2000)}`);
}

async function checkParity(repo, runner, { storesDir, promptsFile }, file) {
  const ran = await runBench(repo, runner, [storesDir, '--step', 'parity', '--prompts', promptsFile]);
  checkRan(ran, 'parity step', repo);
  writeFileSync(file, ran.stdout);
  return JSON.parse(ran.stdout);
}

async function runOnce(repo, runner, { storesDir, steady, promptsFile }, parity, file) {
  const meter = loadMeter();
  const timed = ['--step', 'time', '--parity', parity, '--record', file, '--prompts', promptsFile];
  const args = [storesDir, String(steady), ...timed];
  const ran = await runBench(repo, runner, args);
  const load = await meter.stop();
  checkRan(ran, 'bench', repo);
  return { ...JSON.parse(readFileSync(file, 'utf8')), load };
}

function turnDiffs(a, b) {
  const key = (t) => `${t.phase}:${t.i}`;
  const other = new Map(b.turns.map((t) => [key(t), t]));
  return a.turns.filter((t) => {
    const u = other.get(key(t));
    return u === undefined || u.status !== t.status || u.sha !== t.sha;
  }).length;
}

function parity(a, b) {
  return { turnsDiffer: turnDiffs(a, b), ledgerSame: isDeepStrictEqual(a.ledger, b.ledger) };
}

function median(xs) {
  const s = [...xs].sort((x, y) => x - y);
  return s.length === 0 ? null : s[Math.floor((s.length - 1) / 2)];
}

function range(xs) {
  if (xs.length === 0) return { median: null, min: null, max: null };
  return { median: median(xs), min: Math.min(...xs), max: Math.max(...xs) };
}

function pairStats(pairs, phase) {
  const kept = pairs.filter((p) => !p.base.result.void && !p.head.result.void);
  const base = kept.map((p) => (phase === 'first' ? p.base.result.firstTurnMs : p.base.result[phase].median));
  const head = kept.map((p) => (phase === 'first' ? p.head.result.firstTurnMs : p.head.result[phase].median));
  const ratios = kept.map((_, i) => Number((head[i] / base[i]).toFixed(3)));
  return { pairs: kept.length, base: range(base), head: range(head), headOverBase: range(ratios) };
}

function usage(problem) {
  process.stderr.write(`${problem === undefined ? '' : `${problem}\n`}${USAGE}\n`);
  process.exit(2);
}

function args(argv) {
  const [baseRepo, headRepo, storesDir, pairsArg = '3', steadyArg = '60'] = argv;
  if (!baseRepo || !headRepo || !storesDir) usage();
  if (!COUNT.test(pairsArg)) usage('pairs must be a positive integer');
  if (!COUNT.test(steadyArg)) usage('steady turns must be a positive integer');
  return {
    repos: { base: resolve(baseRepo), head: resolve(headRepo) },
    storesDir: resolve(storesDir),
    pairs: Number(pairsArg),
    steady: Number(steadyArg),
  };
}

async function runPairs({ repos, runners, pairs, ...given }, work) {
  const done = [];
  for (let k = 0; k < pairs; k++) {
    const order = k % 2 === 0 ? ['base', 'head'] : ['head', 'base'];
    const pair = {};
    for (const side of order) {
      const file = join(work, `${side}-${k}.json`);
      pair[side] = await runOnce(repos[side], runners[side], given, parityFile(work, side), file);
      const { result, load } = pair[side];
      process.stderr.write(
        `pair ${k} ${side}: steady ${result.steady.median} ms, load ${load}%, void ${result.void}\n`,
      );
    }
    done.push(pair);
  }
  return done;
}

function copyRunners(repos, work, made) {
  const runners = {};
  for (const [side, repo] of Object.entries(repos)) {
    const runner = join(repo, 'benchmarks', 'speed', `http-prompt-hook.${basename(work)}.${side}.mjs`);
    copyFileSync(join(HERE, 'http-prompt-hook.mjs'), runner, constants.COPYFILE_EXCL);
    made.push(runner);
    runners[side] = runner;
  }
  return runners;
}

async function main() {
  const opts = args(process.argv.slice(2));
  const work = mkdtempSync(join(tmpdir(), 'hippo-http-hook-pairs-'));
  const made = [];
  try {
    const runners = copyRunners(opts.repos, work, made);
    const promptsFile = join(work, 'prompts.json');
    writeFileSync(promptsFile, JSON.stringify({ prompts: benchPrompts(opts.steady) }));
    const given = { ...opts, runners, promptsFile };
    const paritySteps = {
      base: await checkParity(opts.repos.base, runners.base, given, parityFile(work, 'base')),
      head: await checkParity(opts.repos.head, runners.head, given, parityFile(work, 'head')),
    };
    const pairs = await runPairs(given, work);
    const report = {
      parity: paritySteps,
      runs: pairs.map((p, k) => ({
        pair: k,
        base: { ...p.base.result, load: p.base.load },
        head: { ...p.head.result, load: p.head.load },
        headVsBase: parity(p.base, p.head),
      })),
      baseVsBase: pairs.slice(1).map((p) => parity(pairs[0].base, p.base)),
      voidRuns: pairs.flatMap((p) => [p.base, p.head]).filter((r) => r.result.void).length,
      stats: Object.fromEntries(['first', ...PHASES].map((phase) => [phase, pairStats(pairs, phase)])),
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } catch (err) {
    if (err instanceof BenchUsageError) {
      process.stderr.write(err.message);
      process.exitCode = 2;
      return;
    }
    throw err;
  } finally {
    for (const runner of made) rmSync(runner, { force: true });
    rmSync(work, { recursive: true, force: true });
  }
}

await main();
