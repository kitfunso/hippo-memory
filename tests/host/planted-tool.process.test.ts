import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { envPathExt, envSystemRoot, splitPathList } from '../../src/base/util/env.js';
import { errorCode } from '../../src/base/util/log.js';
import { directExts, findOnPath } from '../../src/host/command-path.js';
import { spawnArgv } from '../../src/host/spawn-argv.js';
import { restrictToCurrentUser } from '../../src/host/windows-acl.js';
import { processGit } from '../../src/infra/git-runner.js';
import { collectHandoffEvidence } from '../../src/surface/capture/handoff-evidence.js';

const MARKER = 'stand-in-ran';
const SCRIPT = `process.getBuiltinModule('node:fs').writeFileSync('${MARKER}', 'x');`;
const GIT_WAIT_MS = 30_000;
const win32 = process.platform === 'win32';

function enableWorkingFolderSearch(): void {
  vi.stubEnv('NoDefaultCurrentDirectoryInExePath', undefined);
}

function finished(child: ReturnType<typeof spawnArgv>): Promise<number | null> {
  return new Promise((resolve) => {
    child.on('close', (code) => resolve(code));
    child.on('error', () => resolve(null));
  });
}

describe.runIf(win32)('restrictToCurrentUser', () => {
  let dir: string;
  let home: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hippo-planted-'));
    home = process.cwd();
    copyFileSync(process.execPath, join(dir, 'icacls.exe'));
    writeFileSync(join(dir, 'target'), SCRIPT);
    enableWorkingFolderSearch();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    process.chdir(dir);
  });
  afterEach(() => {
    process.chdir(home);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not run an icacls.exe planted in the working folder', () => {
    restrictToCurrentUser(join(dir, 'target'), envSystemRoot());
    expect(existsSync(join(dir, MARKER))).toBe(false);
  });

  it('skips the ACL with a warn when SystemRoot is not an absolute path', () => {
    restrictToCurrentUser(join(dir, 'target'), 'Windows');
    expect(existsSync(join(dir, MARKER))).toBe(false);
    const written = vi
      .mocked(process.stderr.write)
      .mock.calls.map((c) => String(c[0]))
      .join('');
    expect(written).toContain('SystemRoot is not an absolute path');
  });
});

describe.runIf(win32)('programs planted in the working folder', () => {
  let project: string;
  let home: string;
  const marker = (): string => join(project, MARKER);

  beforeAll(() => {
    project = mkdtempSync(join(tmpdir(), 'hippo-planted-git-'));
    copyFileSync(process.execPath, join(project, 'git.exe'));
    copyFileSync(process.execPath, join(project, 'cmd.exe'));
    writeFileSync(join(project, 'hook.cjs'), SCRIPT);
    writeFileSync(join(project, 'hit.cmd'), '@exit /b 0\r\n');
    copyFileSync(process.execPath, join(project, 'tool.bin'));
    writeFileSync(join(project, 'tool.bin.cmd'), `@echo x> "%~dp0${MARKER}"\r\n`);
    for (const shim of ['git.cmd', 'git.bat']) {
      writeFileSync(join(project, shim), `@echo x> "%~dp0${MARKER}"\r\n`);
    }
    for (const script of ['rev-parse', 'status', 'worktree']) {
      writeFileSync(join(project, script), SCRIPT);
    }
  });
  afterAll(() => {
    rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  beforeEach(() => {
    home = process.cwd();
    enableWorkingFolderSearch();
  });
  afterEach(() => {
    process.chdir(home);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(marker(), { force: true });
  });

  it('processGit does not run a git.exe planted in the folder it runs git in', () => {
    processGit.run(['rev-parse', '--is-inside-work-tree'], {
      cwd: project,
      timeoutMs: GIT_WAIT_MS,
      stderr: 'drop',
    });
    expect(existsSync(marker())).toBe(false);
  });

  it('processGit with no folder does not run a git.exe planted in the working folder', () => {
    process.chdir(project);
    processGit.run(['worktree', 'list', '--porcelain'], { timeoutMs: GIT_WAIT_MS, stderr: 'drop' });
    expect(existsSync(marker())).toBe(false);
  });

  it('collectHandoffEvidence does not run it', () => {
    collectHandoffEvidence(project, 'unknown', { timeoutMs: GIT_WAIT_MS });
    expect(existsSync(marker())).toBe(false);
  });

  it('with no git on PATH, nothing runs and the error reads as before', () => {
    vi.stubEnv('PATH', join(envSystemRoot() ?? 'C:\\Windows', 'System32'));
    const run = processGit.run(['rev-parse', 'HEAD'], {
      cwd: project,
      timeoutMs: GIT_WAIT_MS,
      stderr: 'drop',
    });
    expect(run.ok).toBe(false);
    if (run.ok) return;
    expect([run.status, errorCode(run.error), run.error.message]).toEqual([null, 'ENOENT', 'spawnSync git ENOENT']);
    expect(existsSync(marker())).toBe(false);
  });

  it('spawnArgv runs git from PATH, not from the working folder', async () => {
    const onPath = findOnPath('git', {
      dirs: splitPathList(process.env.PATH ?? ''),
      exts: directExts('win32', envPathExt()),
      platform: 'win32',
    });
    expect(onPath, 'this test needs git on PATH').not.toBeNull();
    process.chdir(project);
    await finished(spawnArgv(['git', 'rev-parse'], { stdio: 'ignore' }));
    expect(existsSync(marker())).toBe(false);
  });

  it('spawnArgv runs a .cmd shim through the system cmd.exe, not one in the working folder', async () => {
    const hook = join(project, 'hook.cjs').replaceAll('\\', '/');
    process.chdir(project);
    const child = spawnArgv([join(project, 'hit.cmd')], {
      stdio: 'ignore',
      env: { ...process.env, NODE_OPTIONS: `--require "${hook}"` },
    });
    expect(await finished(child)).toBe(0);
    expect(existsSync(marker())).toBe(false);
  });

  it('spawnArgv starts an explicit path with a suffix it does not list, not a shim beside it', async () => {
    const tool = join(project, 'tool.bin');
    const child = spawnArgv([tool, '-p', 'process.execPath'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString()));
    expect(await finished(child)).toBe(0);
    expect(out.trim().toLowerCase()).toBe(tool.toLowerCase());
    expect(existsSync(marker())).toBe(false);
  });

  it('spawnArgv starts the .exe on PATH when an earlier PATH folder holds the name as another type', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'hippo-path-types-'));
    try {
      const [a, b] = [join(bin, 'a'), join(bin, 'b')];
      mkdirSync(a);
      mkdirSync(b);
      writeFileSync(join(a, 'git.js'), '');
      copyFileSync(process.execPath, join(b, 'git.exe'));
      vi.stubEnv('PATH', `${a};${b}`);
      vi.stubEnv('PATHEXT', '.JS;.EXE');
      process.chdir(project);
      const child = spawnArgv(['git', '-p', 'process.execPath'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString()));
      expect(await finished(child)).toBe(0);
      expect(out.trim().toLowerCase()).toBe(join(b, 'git.exe').toLowerCase());
    } finally {
      rmSync(bin, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe.runIf(!win32)('git from PATH, POSIX', () => {
  let project: string;
  let home: string;
  const marker = (): string => join(project, MARKER);

  beforeEach(() => {
    home = process.cwd();
    project = mkdtempSync(join(tmpdir(), 'hippo-planted-git-'));
    writeFileSync(join(project, 'git'), `#!/bin/sh\necho x > ${MARKER}\n`);
    writeFileSync(join(project, 'planted'), `#!/bin/sh\necho x > ${MARKER}\n`);
    chmodSync(join(project, 'git'), 0o755);
    chmodSync(join(project, 'planted'), 0o755);
    vi.stubEnv('PATH', `:.:${process.env.PATH ?? ''}`);
  });
  afterEach(() => {
    process.chdir(home);
    vi.unstubAllEnvs();
    rmSync(project, { recursive: true, force: true });
  });

  it('skips . and empty PATH entries that point into the folder git runs in', () => {
    processGit.run(['rev-parse', 'HEAD'], { cwd: project, timeoutMs: GIT_WAIT_MS, stderr: 'drop' });
    expect(existsSync(marker())).toBe(false);
  });

  it('spawnArgv skips . and empty PATH entries for a bare name', async () => {
    process.chdir(project);
    await finished(spawnArgv(['git', 'rev-parse'], { stdio: 'ignore' }));
    expect(existsSync(marker())).toBe(false);
  });

  it('spawnArgv fails a bare name that is on no absolute PATH folder as not found', () => {
    process.chdir(project);
    let thrown: unknown;
    try {
      spawnArgv(['planted'], { stdio: 'ignore' });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toMatchObject({ code: 'ENOENT', message: 'spawn planted ENOENT' });
    expect(existsSync(marker())).toBe(false);
  });
});
