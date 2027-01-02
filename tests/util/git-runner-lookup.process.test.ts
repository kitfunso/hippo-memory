import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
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
  const run = processGit.run(['--version'], { timeoutMs: GIT_WAIT_MS, stderr: 'drop' });
  if (run.ok) return run.stdout.trim().toLowerCase();
  // The Windows stub is a copy of node, which refuses git's flags; the error still names the file.
  const file = /^Command failed: (.+?git\.exe) /i.exec(run.error.message)?.[1];
  return file?.toLowerCase() ?? `error ${errorCode(run.error)}`;
}

describe('processGit in a folder with its own git config', () => {
  it('starts no file monitor that the folder names, and still reads the status', () => {
    const git = (...args: string[]) => processGit.run(args, { cwd: root, timeoutMs: GIT_WAIT_MS, stderr: 'keep' });
    expect(git('init', '--quiet').ok).toBe(true);
    expect(git('config', 'core.fsmonitor', 'echo started > monitor-started; false').ok).toBe(true);
    writeFileSync(join(root, 'note.txt'), 'x');
    const status = git('status', '--porcelain');
    expect(status.ok && status.stdout.trim()).toBe('?? note.txt');
    expect(existsSync(join(root, 'monitor-started'))).toBe(false);
  });
});

describe('processGit and the index of the folder', () => {
  it('reads the status of a touched file without a rewrite of the index', () => {
    const git = (...args: string[]) => processGit.run(args, { cwd: root, timeoutMs: GIT_WAIT_MS, stderr: 'keep' });
    const note = join(root, 'note.txt');
    writeFileSync(note, 'x');
    expect(git('init', '--quiet').ok && git('add', 'note.txt').ok).toBe(true);
    utimesSync(note, new Date(0), new Date(0));
    const before = readFileSync(join(root, '.git', 'index'));
    expect(git('status', '--porcelain').ok).toBe(true);
    expect(readFileSync(join(root, '.git', 'index')).equals(before)).toBe(true);
  });
});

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

describe('processGit with input', () => {
  it('hands the input to git when stderr is dropped', () => {
    writeFileSync(join(root, 'note.txt'), 'x');
    const run = processGit.run(['hash-object', '--stdin'], {
      cwd: root,
      timeoutMs: GIT_WAIT_MS,
      stderr: 'drop',
      input: 'x',
    });
    // The id of the one-byte blob `x`; no input at all would give the empty blob's.
    expect(run.ok && run.stdout.trim()).toBe('c1b0730e0133447badcfd47fd144e254807b06e1');
  });
});

describe('processGit without the wait', () => {
  const call = () => ({ cwd: root, timeoutMs: GIT_WAIT_MS, stderr: 'drop' }) as const;

  it('gives what the waiting call gives, for an answer, an input and a refusal', async () => {
    expect(processGit.run(['init', '--quiet'], call()).ok).toBe(true);
    writeFileSync(join(root, 'note.txt'), 'x');
    const words = [
      ['status', '--porcelain'],
      ['hash-object', '--stdin'],
      ['rev-parse', '--verify', '--quiet', 'none'],
    ];
    for (const args of words) {
      const given = args.includes('--stdin') ? { ...call(), input: 'x' } : call();
      const [now, later] = [processGit.run(args, given), await processGit.start(args, given)];
      const seen = [now, later].map((r) => (r.ok ? r.stdout : r.status));
      expect(seen[1]).toEqual(seen[0]);
    }
  });

  it('starts no file monitor that the folder names', async () => {
    expect(processGit.run(['init', '--quiet'], call()).ok).toBe(true);
    const monitor = ['config', 'core.fsmonitor', 'echo started > monitor-started; false'];
    expect(processGit.run(monitor, call()).ok).toBe(true);
    expect((await processGit.start(['status', '--porcelain'], call())).ok).toBe(true);
    expect(existsSync(join(root, 'monitor-started'))).toBe(false);
  });

  it('gives an error, and never throws, for a late call, a bad word and no git', async () => {
    const wait = ['-c', 'alias.wait=!sleep 2', 'wait'];
    const late = await processGit.start(wait, { ...call(), timeoutMs: 300 });
    expect(late).toMatchObject({ ok: false, status: null });
    expect(await processGit.start(['log', 'a\0b'], call())).toMatchObject({ ok: false, status: null });
    vi.stubEnv('PATH', root);
    const none = await processGit.start(['--version'], call());
    expect(none).toMatchObject({ ok: false, status: null, error: { code: 'ENOENT' } });
  });
});
