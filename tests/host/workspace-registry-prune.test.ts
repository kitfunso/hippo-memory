import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isGoneEntry,
  listRegisteredWorkspaces,
  normalizeWorkspace,
  pruneGoneWorkspaces,
  registerWorkspace,
  workspaceRegistryPath,
} from '../../src/host/workspace-registry.js';
import { removeScratch, runHippo, scratch, type Scratch } from '../_helpers/compaction-hooks.js';

let s: Scratch;
beforeEach(() => {
  s = scratch();
});
afterEach(() => removeScratch(s));

/** Lists a folder, then removes it; the entry is the form the registry holds while the folder exists. */
function listThenRemove(name: string): string {
  const dir = path.join(s.dir, name);
  fs.mkdirSync(dir);
  registerWorkspace(s.globalRoot, dir);
  const listed = normalizeWorkspace(dir);
  fs.rmSync(dir, { recursive: true });
  return listed;
}

describe('isGoneEntry', () => {
  const rows: Array<[string | undefined, boolean]> = [
    ['ENOENT', true],
    ['ENOTDIR', true],
    ['EACCES', false],
    ['EPERM', false],
    ['UNKNOWN', false],
    [undefined, false],
  ];
  it.each(rows)('stat code %s with the volume mounted is gone: %s', (code, gone) => {
    expect(isGoneEntry(code, true)).toBe(gone);
  });
  it.each(rows)('stat code %s with the volume missing is never gone (%s)', (code) => {
    expect(isGoneEntry(code, false)).toBe(false);
  });
});

describe('pruneGoneWorkspaces', () => {
  it('drops a folder that is gone and keeps one that exists', () => {
    registerWorkspace(s.globalRoot, s.proj);
    const gone = listThenRemove('gone');

    expect(pruneGoneWorkspaces(s.globalRoot)).toEqual([gone]);
    expect(listRegisteredWorkspaces(s.globalRoot)).toEqual([normalizeWorkspace(s.proj)]);
    expect(JSON.parse(fs.readFileSync(workspaceRegistryPath(s.globalRoot), 'utf8')).workspaces).toEqual([
      normalizeWorkspace(s.proj),
    ]);
  });

  it('writes nothing when every folder exists', () => {
    registerWorkspace(s.globalRoot, s.proj);
    const file = workspaceRegistryPath(s.globalRoot);
    const old = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(file, old, old);
    const before = { text: fs.readFileSync(file, 'utf8'), mtimeMs: fs.statSync(file).mtimeMs };

    expect(pruneGoneWorkspaces(s.globalRoot)).toEqual([]);
    expect({ text: fs.readFileSync(file, 'utf8'), mtimeMs: fs.statSync(file).mtimeMs }).toEqual(before);
  });

  const freeLetter = [...'ZYXWVUTSRQPONMLKJIHGFED'].find((letter) => !fs.existsSync(`${letter}:/`));
  it.runIf(process.platform === 'win32' && freeLetter !== undefined)(
    'keeps an entry whose drive is not connected',
    () => {
      const unplugged = normalizeWorkspace(`${freeLetter}:/hippo-gone/project`);
      registerWorkspace(s.globalRoot, unplugged);
      const gone = listThenRemove('gone');

      expect(pruneGoneWorkspaces(s.globalRoot)).toEqual([gone]);
      expect(listRegisteredWorkspaces(s.globalRoot)).toEqual([unplugged]);
    },
  );
});

describe('hippo daily-runner', () => {
  it('drops the gone folder, says so once, and leaves a clean list alone', async () => {
    registerWorkspace(s.globalRoot, s.proj);
    listThenRemove('gone');

    const first = await runHippo(['daily-runner'], s.dir, s.env);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('Dropped 1 workspace whose folder is gone.');
    expect(listRegisteredWorkspaces(s.globalRoot)).toEqual([normalizeWorkspace(s.proj)]);

    const second = await runHippo(['daily-runner'], s.dir, s.env);
    expect(second.status).toBe(0);
    expect(second.stdout).not.toContain('Dropped');
  });
});
