import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { directExts, findOnPath } from '../../src/host/command-path.js';

const win32 = process.platform === 'win32';
const PROGRAM = win32 ? 'git.exe' : 'git';
const EXTS = win32 ? ['.EXE'] : [''];
const FOUND = win32 ? 'git.EXE' : 'git';

let root: string;
let home: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hippo-command-path-'));
  home = process.cwd();
});
afterEach(() => {
  process.chdir(home);
  rmSync(root, { recursive: true, force: true });
});

function folder(name: string, files: Readonly<Record<string, number>> = {}): string {
  const dir = mkdtempSync(join(root, `${name}-`));
  for (const [file, mode] of Object.entries(files)) {
    writeFileSync(join(dir, file), '');
    chmodSync(join(dir, file), mode);
  }
  return dir;
}

const search = (dirs: readonly string[], exts: readonly string[] = EXTS) => ({
  dirs,
  exts,
  platform: process.platform,
});

describe('findOnPath', () => {
  it.runIf(win32)('skips relative, drive-relative and root-relative PATH entries', () => {
    const a = folder('a', { [PROGRAM]: 0o755 });
    const b = folder('b', { [PROGRAM]: 0o755 });
    process.chdir(a);
    expect(findOnPath('git', search(['.', a.slice(0, 2), a.slice(2), b]))).toBe(join(b, FOUND));
  });

  it.runIf(!win32)('skips empty and relative PATH entries', () => {
    const a = folder('a', { [PROGRAM]: 0o755 });
    const c = folder('c', { [PROGRAM]: 0o755 });
    const b = folder('b', { [PROGRAM]: 0o755 });
    process.chdir(a);
    expect(findOnPath('git', search(['', '.', relative(a, c), b]))).toBe(join(b, FOUND));
  });

  it('walks PATH folders in order and tries extensions in the order given', () => {
    if (win32) {
      const empty = folder('empty');
      const b = folder('b', { 'git.com': 0o755, 'git.exe': 0o755 });
      expect(findOnPath('git', search([empty, b], ['.EXE', '.COM']))).toBe(join(b, 'git.EXE'));
    } else {
      const first = folder('first', { git: 0o755 });
      const second = folder('second', { git: 0o755 });
      expect(findOnPath('git', search([first, second]))).toBe(join(first, 'git'));
    }
  });

  it.runIf(!win32)('skips a file with no execute bit', () => {
    const a = folder('a', { git: 0o644 });
    const b = folder('b', { git: 0o755 });
    expect(findOnPath('git', search([a, b]))).toBe(join(b, 'git'));
  });

  it.runIf(win32)('skips a PATH entry it cannot read, as the system does', () => {
    const b = folder('b', { [PROGRAM]: 0o755 });
    expect(findOnPath('git', search(['//nosuchserver.invalid/share', b]))).toBe(join(b, FOUND));
  });

  it.runIf(!win32)('skips a PATH entry that is a file, not a folder', () => {
    const a = folder('a', { notafolder: 0o755 });
    const b = folder('b', { git: 0o755 });
    expect(findOnPath('git', search([join(a, 'notafolder'), b]))).toBe(join(b, FOUND));
  });

  it('returns null when no PATH folder holds the program', () => {
    expect(findOnPath('git', search([folder('empty')]))).toBeNull();
  });
});

describe('directExts', () => {
  it('is the bare name off Windows', () => {
    expect(directExts('linux', '.EXE')).toEqual(['']);
  });

  it('keeps .COM and .EXE from PATHEXT, in its order', () => {
    expect(directExts('win32', '.CMD;.EXE;.COM')).toEqual(['.EXE', '.COM']);
  });

  it('falls back to .COM then .EXE', () => {
    expect(directExts('win32', undefined)).toEqual(['.COM', '.EXE']);
    expect(directExts('win32', '.BAT')).toEqual(['.COM', '.EXE']);
  });
});
