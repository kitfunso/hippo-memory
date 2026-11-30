import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execSync } from 'node:child_process';

export function quote(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

export function runCommand(command, cwd) {
  return execSync(command, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

export function packAndInstall(repoRoot, run = runCommand) {
  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-pack-'));
  const installDir = path.join(scratchRoot, 'install');
  const cleanup = () => fs.rmSync(scratchRoot, { recursive: true, force: true });
  try {
    fs.mkdirSync(installDir, { recursive: true });
    const packOutput = run(`npm pack --json --pack-destination ${quote(scratchRoot)}`, repoRoot);
    const tarballName = JSON.parse(packOutput)?.[0]?.filename;
    if (!tarballName) {
      throw new Error(`Could not parse npm pack output: ${packOutput}`);
    }
    run('npm init -y', installDir);
    run(`npm install --no-audit --no-fund ${quote(path.join(scratchRoot, tarballName))}`, installDir);
    return { scratchRoot, installDir, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
