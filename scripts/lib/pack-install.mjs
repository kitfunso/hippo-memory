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

function runProcess(command, file, args, cwd, timeoutMs) {
  const run = spawnSync(file, args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  if (run.error?.code === 'ETIMEDOUT') {
    throw new Error(`${command} did not finish in ${timeoutMs} ms and was killed`);
  }
  if (run.error) throw new Error(`${command} could not start: ${run.error.message}`);
  if (run.status !== 0) {
    throw new Error(`${command} exited with ${run.status}: ${run.stderr}`);
  }
  return run.stdout.trim();
}

export function runNpm(args, cwd, timeoutMs) {
  return runProcess(`npm ${args.join(' ')}`, process.execPath, [npmCli(), ...args], cwd, timeoutMs);
}

function tarCli() {
  if (process.platform !== 'win32') return 'tar';
  return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
}

function packThen(what, repoRoot, { deadlineMs = DEFAULT_DEADLINE_MS, log = () => {} }, place) {
  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-pack-'));
  const installDir = path.join(scratchRoot, 'install');
  const cleanup = () => fs.rmSync(scratchRoot, { recursive: true, force: true });
  const endsAt = Date.now() + deadlineMs;
  const step = (stopLabel, logLine, work) => {
    const left = endsAt - Date.now();
    if (left <= 0) {
      throw new Error(`${what} did not finish in ${deadlineMs} ms; stopped before ${stopLabel}`);
    }
    log(logLine);
    return work(left);
  };
  try {
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, 'package.json'), '{"name":"hippo-pack-install","private":true}\n');
    const packArgs = ['pack', '--json', '--ignore-scripts', '--pack-destination', scratchRoot];
    const packOutput = step('npm pack', `npm ${packArgs.join(' ')}`, (left) => runNpm(packArgs, repoRoot, left));
    const { filename, name } = JSON.parse(packOutput)?.[0] ?? {};
    if (!filename || !name) {
      throw new Error(`Could not parse npm pack output: ${packOutput}`);
    }
    place({ step, installDir, name, tarball: path.join(scratchRoot, filename) });
    return { scratchRoot, installDir, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function packAndInstall(repoRoot, options = {}) {
  return packThen('pack and install', repoRoot, options, ({ step, installDir, tarball }) => {
    const args = ['install', '--no-audit', '--no-fund', '--ignore-scripts', tarball];
    step('npm install', `npm ${args.join(' ')}`, (left) => runNpm(args, installDir, left));
  });
}

export function packAndExtract(repoRoot, options = {}) {
  return packThen('pack and extract', repoRoot, options, ({ step, installDir, name, tarball }) => {
    const packageDir = path.join(installDir, 'node_modules', name);
    fs.mkdirSync(packageDir, { recursive: true });
    const args = ['-xzf', tarball, '-C', packageDir, '--strip-components=1'];
    const command = `tar ${args.join(' ')}`;
    step('tar', command, (left) => runProcess(command, tarCli(), args, installDir, left));
  });
}
