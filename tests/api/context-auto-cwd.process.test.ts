import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { autoDetectContext } from '../../src/api/context/context-auto.js';
import { processGit } from '../../src/infra/git-runner.js';

let repo: string;
let prevCwd: string;

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: repo, stdio: 'ignore', windowsHide: true });
}

beforeEach(() => {
  prevCwd = process.cwd();
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-ctx-auto-cwd-'));
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(repo, 'deployment.txt'), 'one\n');
  git('add', 'deployment.txt');
  git('commit', '-qm', 'init');
  fs.writeFileSync(path.join(repo, 'deployment.txt'), 'one\ntwo\n');
});

afterEach(() => {
  process.chdir(prevCwd);
  fs.rmSync(repo, { recursive: true, force: true });
});

describe('autoDetectContext cwd', () => {
  it('reads the folder it is given, not the one this process runs in', () => {
    process.chdir(os.tmpdir());
    expect(autoDetectContext(processGit, repo)).toBe('deployment txt');
  });
});
