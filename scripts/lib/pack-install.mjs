import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

const DEFAULT_DEADLINE_MS = 120_000;

function npmCli() {
  const bin = path.dirname(process.execPath);
  const fromExecPath = process.env.npm_execpath
    ? [path.join(path.dirname(process.env.npm_execpath), 'npm-cli.js')]
    : [];
  const beside = (dir) => [
    path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  const onPath = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).flatMap(beside);
  const cli = [...fromExecPath, ...beside(bin), ...onPath].find((candidate) => fs.existsSync(candidate));
  if (!cli) {
    throw new Error('npm-cli.js not found from npm_execpath, beside node or on PATH; run through npm or install npm');
  }
  return cli;
}

export function runNpm(args, cwd, timeoutMs) {
  const run = spawnSync(process.execPath, [npmCli(), ...args], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  const command = `npm ${args.join(' ')}`;
  if (run.error?.code === 'ETIMEDOUT') {
    throw new Error(`${command} did not finish in ${timeoutMs} ms and was killed`);
  }
  if (run.error) throw new Error(`${command} could not start: ${run.error.message}`);
  if (run.status !== 0) {
    throw new Error(`${command} exited with ${run.status}: ${run.stderr}`);
  }
  return run.stdout.trim();
}

export function packAndInstall(repoRoot, { deadlineMs = DEFAULT_DEADLINE_MS, log = () => {} } = {}) {
  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-pack-'));
  const installDir = path.join(scratchRoot, 'install');
  const cleanup = () => fs.rmSync(scratchRoot, { recursive: true, force: true });
  const endsAt = Date.now() + deadlineMs;
  const step = (args, cwd) => {
    const left = endsAt - Date.now();
    if (left <= 0) {
      throw new Error(`pack and install did not finish in ${deadlineMs} ms; stopped before npm ${args[0]}`);
    }
    log(`npm ${args.join(' ')}`);
    return runNpm(args, cwd, left);
  };
  try {
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, 'package.json'), '{"name":"hippo-pack-install","private":true}\n');
    const packOutput = step(['pack', '--json', '--ignore-scripts', '--pack-destination', scratchRoot], repoRoot);
    const tarballName = JSON.parse(packOutput)?.[0]?.filename;
    if (!tarballName) {
      throw new Error(`Could not parse npm pack output: ${packOutput}`);
    }
    step(['install', '--no-audit', '--no-fund', '--ignore-scripts', path.join(scratchRoot, tarballName)], installDir);
    return { scratchRoot, installDir, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
