import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainModule } from '../../scripts/lib/is-main-module.mjs';

describe('isMainModule', () => {
  let dir: string;
  let real: string;
  let link: string;
  const originalArgv = process.argv;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'is-main-module-'));
    real = join(dir, 'real');
    link = join(dir, 'link');
    mkdirSync(real);
    writeFileSync(join(real, 'entry.mjs'), '');
    writeFileSync(join(real, 'other.mjs'), '');
    symlinkSync(real, link, 'junction');
  });
  afterEach(() => {
    process.argv = originalArgv;
    vi.restoreAllMocks();
    if (existsSync(link)) unlinkSync(link);
    rmSync(dir, { recursive: true, force: true });
  });

  it('is true for the entry file named by its real path', () => {
    expect(isMainModule(pathToFileURL(join(real, 'entry.mjs')).href, join(real, 'entry.mjs'))).toBe(true);
  });

  it('is true when the entry path goes through a link and the module URL is the real path', () => {
    const moduleUrl = pathToFileURL(join(real, 'entry.mjs')).href;
    const entry = join(link, 'entry.mjs');
    expect(pathToFileURL(entry).href).not.toBe(moduleUrl);
    expect(isMainModule(moduleUrl, entry)).toBe(true);
  });

  it('is false for another file, a missing entry and no entry', () => {
    const moduleUrl = pathToFileURL(join(real, 'entry.mjs')).href;
    expect(isMainModule(moduleUrl, join(link, 'other.mjs'))).toBe(false);
    expect(isMainModule(moduleUrl, join(link, 'missing.mjs'))).toBe(false);
    expect(isMainModule(moduleUrl, '')).toBe(false);
  });

  it('is false, and does not throw, when the process has no argv[1]', () => {
    process.argv = [originalArgv[0]];
    expect(process.argv[1]).toBeUndefined();
    expect(isMainModule(pathToFileURL(join(real, 'entry.mjs')).href)).toBe(false);
  });

  it('is false, and does not throw, for an entry that cannot be resolved', () => {
    const moduleUrl = pathToFileURL(join(real, 'entry.mjs')).href;
    expect(isMainModule(moduleUrl, join(real, 'entry.mjs', 'inside-a-file'))).toBe(false);
    expect(isMainModule(moduleUrl, `${join(real, 'entry.mjs')}\u0000`)).toBe(false);
  });

  it.each(['EACCES', 'EPERM', 'EIO', 'ELOOP'])(
    'rethrows %s from resolving the entry, so a guarded check does not skip itself',
    (code) => {
      const failure = Object.assign(new Error(`planted ${code}`), { code });
      vi.spyOn(realpathSync, 'native').mockImplementation(() => {
        throw failure;
      });
      expect(() => isMainModule(pathToFileURL(join(real, 'entry.mjs')).href, join(real, 'entry.mjs'))).toThrow(failure);
    },
  );

  it('reads argv[1] when no entry is given', () => {
    process.argv = [originalArgv[0], join(link, 'entry.mjs')];
    expect(isMainModule(pathToFileURL(join(real, 'entry.mjs')).href)).toBe(true);
  });
});
