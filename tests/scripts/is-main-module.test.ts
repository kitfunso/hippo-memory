import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainModule } from '../../scripts/lib/is-main-module.mjs';

describe('isMainModule', () => {
  let dir: string;
  let real: string;
  let link: string;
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
    unlinkSync(link);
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
});
