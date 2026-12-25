import { execFileSync } from 'node:child_process';
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { issueLocalKey, localKeyPath } from '../../src/surface/server/local-key.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hippo-acl-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const aclEntries = (file: string): string[] =>
  execFileSync('icacls', [file], { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter((l) => /:\(/.test(l));
// The SID names Everyone in any locale.
const grantEveryone = (file: string): void => {
  execFileSync('icacls', [file, '/grant', '*S-1-1-0:(R)'], { stdio: 'pipe' });
};
const expectCurrentUserOnly = (file: string): void => {
  const entries = aclEntries(file);
  expect(entries).toHaveLength(1);
  expect(entries[0]!.toLowerCase()).toContain(userInfo().username.toLowerCase());
};

describe.runIf(process.platform === 'win32')('server.key ACL on Windows', () => {
  it('is held by the current user alone, with nothing inherited', () => {
    issueLocalKey(root);
    const entries = aclEntries(localKeyPath(root));
    expect(entries).toHaveLength(1);
    expect(entries[0]!.toLowerCase()).toContain(userInfo().username.toLowerCase());
    expect(entries[0]).not.toContain('(I)');
  });

  it('keeps none of the grants an old key file held', () => {
    writeFileSync(localKeyPath(root), 'old');
    grantEveryone(localKeyPath(root));
    issueLocalKey(root);
    expectCurrentUserOnly(localKeyPath(root));
  });

  // A key written in place would land in the inode the other link shares, under that link's grants.
  it('writes a new private file over a hard link, so the other link never holds the key', () => {
    const other = join(root, 'other.txt');
    writeFileSync(other, 'old');
    grantEveryone(other);
    linkSync(other, localKeyPath(root));
    issueLocalKey(root);
    expectCurrentUserOnly(localKeyPath(root));
    expect(readFileSync(other, 'utf8')).not.toContain(readFileSync(localKeyPath(root), 'utf8').trim());
  });
});

// A POSIX host finds the "C:\\..." program name on PATH, so a stand-in icacls shows what hippo asks of the real one.
describe.runIf(process.platform !== 'win32')('the icacls calls of a key written as on Windows', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const { username } = userInfo();

  function issueWith(icacls: string) {
    const program = join(root, 'C:\\Windows\\System32\\icacls.exe');
    writeFileSync(program, `#!/bin/sh\nprintf '%s\\n' "$4" >> "${join(root, 'calls')}"\n${icacls}\n`);
    chmodSync(program, 0o755);
    vi.stubEnv('PATH', `${root}${delimiter}${process.env.PATH}`);
    vi.stubEnv('SystemRoot', 'C:\\Windows');
    vi.stubEnv('USERDOMAIN', 'AzureAD');
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      issueLocalKey(root);
      const warned = stderr.mock.calls.map((call) => String(call[0])).join('');
      return { calls: readFileSync(join(root, 'calls'), 'utf8'), warned };
    } finally {
      Object.defineProperty(process, 'platform', platform);
      stderr.mockRestore();
    }
  }

  it('name the account with its domain when Windows does not know the bare name', () => {
    const { calls, warned } = issueWith(`[ "$4" = 'AzureAD\\${username}:F' ]`);
    expect(calls).toBe(`${username}:F\nAzureAD\\${username}:F\n`);
    expect(warned).toBe('');
  });

  it('end in a warning whose command names the key file, not the temp file', () => {
    const { warned } = issueWith('exit 1');
    expect(warned).toContain(`run icacls "${localKeyPath(root)}" /inheritance:r /grant:r "AzureAD\\${username}:F"`);
    expect(warned).not.toMatch(/could not limit \S*\.tmp/);
  });
});
