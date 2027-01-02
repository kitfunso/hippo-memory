// Folders, repos and turns for the tests of the guard turn reader.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GitStarter } from '../../src/base/ports/git.js';
import { processGit } from '../../src/infra/git-runner.js';
import { readTurn, type Turn } from '../../src/surface/capture/turn-reader.js';
import { commit, initGitRepo } from './churn-git-repo.js';
import { clock, writeTranscript } from './guard-transcript.js';
import { removeDir } from './remove-dir.js';

const made: string[] = [];
export const removeFolders = (): void => made.splice(0).forEach(removeDir);
// One git call on a loaded machine can pass the reader's budget on its own.
export const patient: GitStarter = {
  start: (args, call) => processGit.start(args, { ...call, timeoutMs: 30_000 }),
};

export const slashed = (p: string): string => p.replaceAll('\\', '/');

export function folder(): string {
  const dir = slashed(realpathSync.native(mkdtempSync(join(tmpdir(), 'hippo-turn-'))));
  made.push(dir);
  return dir;
}

export function repo(name = 'work'): string {
  const dir = `${folder()}/${name}`;
  mkdirSync(dir);
  initGitRepo(dir);
  return dir;
}

export function write(dir: string, name: string, text: string | Buffer): void {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), text);
}

export function read(lines: Parameters<typeof writeTranscript>[1]): Turn {
  const turn = readTurn(writeTranscript(join(folder(), 't.jsonl'), lines));
  if (!turn) throw new Error('no turn');
  return turn;
}

export const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** Commits all of `dir` at `seconds` and gives the short sha, as `git commit` prints it. */
export function save(dir: string, seconds: number, message: string): string {
  commit(dir, clock(seconds), message);
  return git(dir, 'rev-parse', '--short', 'HEAD');
}
