// With no byte free, SQLite cannot make its shared-memory file and says only "disk I/O error", which reads as a broken
// disk; doctor then sent the user to the file permissions.
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { openFix } from '../../src/base/errors/store-open.js';
import { openHippoDb, openHippoDbReadOnly } from '../../src/db/index.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { makeRoot } from '../_helpers/make-root.js';

const IOERR_SHMSIZE = 4874;

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

function openWithFreeBlocks(root: string, blocks: number | Error, open = openHippoDb): Error {
  const real = fs.statfsSync(root);
  vi.spyOn(fs, 'statfsSync').mockImplementation(() => {
    if (blocks instanceof Error) throw blocks;
    return { ...real, bavail: blocks };
  });
  syncBuiltinESMExports();
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(() => {
    throw Object.assign(new Error('disk I/O error'), { errcode: IOERR_SHMSIZE });
  });
  try {
    open(root);
  } catch (err) {
    if (err instanceof Error) return err;
  }
  throw new Error('the open did not fail');
}

describe('an open that ends in an I/O error', () => {
  it('names the full disk when no space is left, and doctor says what to do', () => {
    const root = makeRoot('disk-full');
    const err = openWithFreeBlocks(root, 0);
    expect(err.message).toBe(`no space left on the disk that holds ${root}; free some space and retry`);
    expect(openFix(err)).toBe('free some disk space');
  });

  it('names it for the read-only open of doctor too', () => {
    const root = makeRoot('disk-full-doctor');
    expect(openWithFreeBlocks(root, 0, openHippoDbReadOnly).message).toContain('no space left on the disk');
  });

  it('keeps the error of SQLite when the disk has room', () => {
    expect(openWithFreeBlocks(makeRoot('disk-room'), 1_000_000).message).toBe('disk I/O error');
  });

  it('keeps the error of SQLite when the free space cannot be read', () => {
    const gone = Object.assign(new Error('ENOENT: no such file or directory, statfs'), { code: 'ENOENT' });
    expect(openWithFreeBlocks(makeRoot('disk-gone'), gone).message).toBe('disk I/O error');
  });
});
