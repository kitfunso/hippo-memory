import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorCode } from '../../src/base/util/log.js';
import { spawnArgv } from '../../src/host/spawn-argv.js';
import { processGit } from '../../src/infra/git-runner.js';

const win32 = process.platform === 'win32';
const GIT_WAIT_MS = 30_000;
const SYSTEM_GIT = existsSync('/usr/bin/git') || existsSync('/bin/git');

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hippo-git-lookup-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function stubGit(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  const file = join(dir, win32 ? 'git.exe' : 'git');
  if (win32) {
    copyFileSync(process.execPath, file);
  } else {
    writeFileSync(file, '#!/bin/sh\necho "$0"\n');
    chmodSync(file, 0o755);
  }
  return file;
}

function stubName(): string {
  const run = processGit.run(['-p', 'process.execPath'], { timeoutMs: GIT_WAIT_MS, stderr: 'drop' });
  return run.ok ? run.stdout.trim().toLowerCase() : `error ${errorCode(run.error)}`;
}

describe('processGit lookup', () => {
  it('fails one call with ENOENT when its git vanishes, then finds the next PATH folder', () => {
    const first = stubGit('first');
    const second = stubGit('second');
    vi.stubEnv('PATH', [join(root, 'first'), join(root, 'second')].join(delimiter));
    expect(stubName()).toBe(first.toLowerCase());
    rmSync(first, { recursive: true, maxRetries: 10, retryDelay: 100 });
    expect(stubName()).toBe('error ENOENT');
    expect(stubName()).toBe(second.toLowerCase());
  });

  it.runIf(!win32 && SYSTEM_GIT)('searches /usr/bin and /bin when PATH is unset', async () => {
    vi.stubEnv('PATH', undefined);
    const run = processGit.run(['--version'], { timeoutMs: GIT_WAIT_MS, stderr: 'drop' });
    expect(run.ok).toBe(true);
    const child = spawnArgv(['git', '--version'], { stdio: 'ignore' });
    const code = await new Promise<number | null>((resolve) => {
      child.on('close', (status) => resolve(status));
      child.on('error', () => resolve(null));
    });
    expect(code).toBe(0);
  });
});
