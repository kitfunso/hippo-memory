#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_BIN = path.resolve(HERE, '..', '..', 'bin', 'hippo.js');
const ARMS = ['global', 'local', 'bare'];
const USAGE = `Usage: node benchmarks/speed/cli-start.mjs [options] [-- <hippo args>]
  --runs <n>           timed runs per arm and command (default 20)
  --arms <list>        comma list of global (hippo on PATH), local (node <bin>) and bare (node -e '', the floor)
                       (default global,local)
  --bin <file>         bin script for the local arm (default bin/hippo.js of this checkout)
  --cmd "<args>"       one command to time; repeat for several (default: --version)
  --source-db <file>   copy this hippo.db with a read-only VACUUM INTO into a temp HIPPO_HOME
  --home <dir>         use this folder as HIPPO_HOME (default: an empty temp folder)
  --keep-home          keep the temp HIPPO_HOME after the run
One JSON line per arm and command: {"arm","command","runs","median_ms","p90_ms","min_ms","max_ms","exit_codes"}.`;

function parseOptions(argv) {
  const opts = { runs: 20, arms: ['global', 'local'], bin: REPO_BIN, cmds: [], keep: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--help') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    }
    if (arg === '--keep-home') opts.keep = true;
    else if (arg === '--runs') opts.runs = Number(argv[++i]);
    else if (arg === '--arms') opts.arms = String(argv[++i]).split(',');
    else if (arg === '--bin') opts.bin = path.resolve(argv[++i]);
    else if (arg === '--cmd') opts.cmds.push(String(argv[++i]).split(' ').filter(Boolean));
    else if (arg === '--source-db') opts.sourceDb = path.resolve(argv[++i]);
    else if (arg === '--home') opts.home = path.resolve(argv[++i]);
    else fail(`unknown option ${arg}\n${USAGE}`);
  }
  if (rest.length > 0) opts.cmds.push(rest);
  if (opts.cmds.length === 0) opts.cmds.push(['--version']);
  if (!Number.isInteger(opts.runs) || opts.runs < 1) fail('--runs needs a positive integer');
  for (const arm of opts.arms) if (!ARMS.includes(arm)) fail(`unknown arm ${arm}`);
  return opts;
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

async function snapshotStore(sourceDb, home) {
  for (const sidecar of ['-wal', '-shm']) {
    if (existsSync(sourceDb + sidecar)) {
      fail(`${sourceDb + sidecar} exists: a writer has the store open; retry when it is closed`);
    }
  }
  const { DatabaseSync } = await import('node:sqlite');
  const source = new DatabaseSync(`${pathToFileURL(sourceDb).href}?immutable=1`, { readOnly: true });
  try {
    source.exec(`VACUUM INTO '${path.join(home, 'hippo.db').replaceAll("'", "''")}'`);
  } finally {
    source.close();
  }
}

function spawnArm(arm, bin, args, env, cwd) {
  const options = { env, cwd, stdio: 'ignore' };
  if (arm === 'global') return spawnSync(['hippo', ...args].join(' '), { ...options, shell: true });
  if (arm === 'bare') return spawnSync(process.execPath, ['-e', ''], options);
  return spawnSync(process.execPath, [bin, ...args], options);
}

function timeOnce(arm, bin, args, env, cwd) {
  const start = process.hrtime.bigint();
  const result = spawnArm(arm, bin, args, env, cwd);
  return { ms: Number(process.hrtime.bigint() - start) / 1e6, status: result.status };
}

function quantile(sorted, q) {
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
}

function measure(opts, env, cwd) {
  const lines = [];
  for (const args of opts.cmds) {
    const samples = new Map(opts.arms.map((arm) => [arm, { ms: [], codes: new Set() }]));
    for (const arm of opts.arms) timeOnce(arm, opts.bin, args, env, cwd);
    for (let i = 0; i < opts.runs; i++) {
      for (const arm of opts.arms) {
        const { ms, status } = timeOnce(arm, opts.bin, args, env, cwd);
        samples.get(arm).ms.push(ms);
        samples.get(arm).codes.add(status);
      }
    }
    for (const [arm, { ms, codes }] of samples) {
      const sorted = [...ms].sort((a, b) => a - b);
      const round = (n) => Math.round(n * 10) / 10;
      lines.push({
        arm,
        command: args.join(' '),
        runs: opts.runs,
        median_ms: round(quantile(sorted, 0.5)),
        p90_ms: round(quantile(sorted, 0.9)),
        min_ms: round(sorted[0]),
        max_ms: round(sorted[sorted.length - 1]),
        exit_codes: [...codes],
      });
    }
  }
  return lines;
}

async function main() {
  const opts = parseOptions(process.argv.slice(2));
  const ownsHome = opts.home === undefined;
  const home = opts.home ?? mkdtempSync(path.join(tmpdir(), 'hippo-cli-start-'));
  const cwd = mkdtempSync(path.join(tmpdir(), 'hippo-cli-start-cwd-'));
  mkdirSync(home, { recursive: true });
  try {
    if (opts.sourceDb) await snapshotStore(opts.sourceDb, home);
    const env = { ...process.env, HIPPO_HOME: home, HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
    for (const line of measure(opts, env, cwd)) process.stdout.write(`${JSON.stringify(line)}\n`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    if (ownsHome && !opts.keep) rmSync(home, { recursive: true, force: true });
  }
}

await main();
