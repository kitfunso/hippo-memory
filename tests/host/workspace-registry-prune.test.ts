import * as fs from 'node:fs';
import fsDefault from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isGoneEntry,
  listRegisteredWorkspaces,
  normalizeWorkspace,
  pruneGoneWorkspaces,
  registerWorkspace,
  volumeRootOf,
  workspaceRegistryPath,
} from '../../src/host/workspace-registry.js';
import { removeScratch, runHippo, scratch, type Scratch } from '../_helpers/compaction-hooks.js';

let s: Scratch;
beforeEach(() => {
  s = scratch();
});
afterEach(() => removeScratch(s));

function listThenRemove(name: string): string {
  const dir = path.join(s.dir, name);
  fs.mkdirSync(dir);
  registerWorkspace(s.globalRoot, dir);
  const listed = normalizeWorkspace(dir);
  fs.rmSync(dir, { recursive: true });
  return listed;
}

function prune(): string[] {
  return pruneGoneWorkspaces(s.globalRoot, listRegisteredWorkspaces(s.globalRoot));
}

function busyAfterFirstRead(file: string): () => void {
  const real = fsDefault.readFileSync;
  let reads = 0;
  const read = vi.spyOn(fsDefault, 'readFileSync').mockImplementation((target, options) => {
    if (path.resolve(String(target)) === path.resolve(file) && ++reads > 1) {
      throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${file}'`), { code: 'EBUSY' });
    }
    return real(target, options);
  });
  syncBuiltinESMExports();
  return () => {
    read.mockRestore();
    syncBuiltinESMExports();
  };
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

describe('volumeRootOf', () => {
  const rows: Array<[string, string]> = [
    ['/Volumes/SSD/code/app', '/Volumes/SSD'],
    ['/media/keith/USB/p', '/media/keith/USB'],
    ['/run/media/keith/USB/p', '/run/media/keith/USB'],
    ['/mnt/data/p', '/mnt/data'],
    ['/home/keith/p', '/'],
    ['/Volumes', '/'],
  ];
  it.each(rows)('%s is on %s', (entry, root) => {
    expect(volumeRootOf(entry)).toBe(root);
  });

  const winRows: Array<[string, string]> = [
    ['C:/Users/x/p', 'C:/'],
    ['//server/share/p', '//server/share/'],
  ];
  it.runIf(process.platform === 'win32').each(winRows)('%s is on %s', (entry, root) => {
    expect(volumeRootOf(entry)).toBe(root);
  });
});

describe('pruneGoneWorkspaces', () => {
  it('drops each folder that is gone, a path under a file too, and keeps one that exists', () => {
    registerWorkspace(s.globalRoot, s.proj);
    const file = path.join(s.dir, 'plain-file');
    fs.writeFileSync(file, '');
    const underFile = normalizeWorkspace(path.join(file, 'project'));
    registerWorkspace(s.globalRoot, underFile);
    const gone = [listThenRemove('gone-a'), listThenRemove('gone-b'), underFile].sort();

    expect([...prune()].sort()).toEqual(gone);
    expect(listRegisteredWorkspaces(s.globalRoot)).toEqual([normalizeWorkspace(s.proj)]);
    expect(JSON.parse(fs.readFileSync(workspaceRegistryPath(s.globalRoot), 'utf8')).workspaces).toEqual([
      normalizeWorkspace(s.proj),
    ]);
  });

  it('never writes the list in place, so a hard link to it keeps the old list', () => {
    registerWorkspace(s.globalRoot, s.proj);
    listThenRemove('gone');
    const file = workspaceRegistryPath(s.globalRoot);
    const link = `${file}.link`;
    fs.linkSync(file, link);
    const before = fs.readFileSync(link, 'utf8');

    expect(prune()).toHaveLength(1);
    expect(fs.readFileSync(link, 'utf8')).toBe(before);
  });

  it('writes nothing when every folder exists', () => {
    registerWorkspace(s.globalRoot, s.proj);
    const file = workspaceRegistryPath(s.globalRoot);
    const old = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(file, old, old);
    const before = { text: fs.readFileSync(file, 'utf8'), mtimeMs: fs.statSync(file).mtimeMs };

    expect(prune()).toEqual([]);
    expect({ text: fs.readFileSync(file, 'utf8'), mtimeMs: fs.statSync(file).mtimeMs }).toEqual(before);
  });

  const freeLetter = [...'ZYXWVUTSRQPONMLKJIHGFED'].find((letter) => !fs.existsSync(`${letter}:/`));
  it.runIf(process.platform === 'win32' && freeLetter !== undefined)(
    'keeps an entry whose drive is not connected',
    () => {
      const unplugged = normalizeWorkspace(`${freeLetter}:/hippo-gone/project`);
      registerWorkspace(s.globalRoot, unplugged);
      const gone = listThenRemove('gone');

      expect(prune()).toEqual([gone]);
      expect(listRegisteredWorkspaces(s.globalRoot)).toEqual([unplugged]);
    },
  );

  it.runIf(process.platform !== 'win32')('keeps an entry on an ejected removable drive', () => {
    const ejected = normalizeWorkspace(`/Volumes/hippo-ejected-${process.pid}/project`);
    registerWorkspace(s.globalRoot, ejected);
    const gone = listThenRemove('gone');

    expect(prune()).toEqual([gone]);
    expect(listRegisteredWorkspaces(s.globalRoot)).toEqual([ejected]);
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'keeps an entry whose folder cannot be read',
    () => {
      const parent = path.join(s.dir, 'locked');
      const locked = path.join(parent, 'project');
      fs.mkdirSync(locked, { recursive: true });
      registerWorkspace(s.globalRoot, locked);
      const listed = normalizeWorkspace(locked);
      const gone = listThenRemove('gone');

      fs.chmodSync(parent, 0o000);
      try {
        expect(prune()).toEqual([gone]);
      } finally {
        fs.chmodSync(parent, 0o755);
      }
      expect(listRegisteredWorkspaces(s.globalRoot)).toEqual([listed]);
    },
  );
});

describe('hippo daily-runner', () => {
  it('drops the gone folder, says so once, and leaves a clean list alone', async () => {
    registerWorkspace(s.globalRoot, s.proj);
    const gone = listThenRemove('gone');

    const first = await runHippo(['daily-runner'], s.dir, s.env);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('Dropped 1 workspace whose folder is gone.');
    expect(first.stdout).toContain(`\n  ${gone}\n`);
    expect(listRegisteredWorkspaces(s.globalRoot)).toEqual([normalizeWorkspace(s.proj)]);

    const file = workspaceRegistryPath(s.globalRoot);
    const old = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(file, old, old);
    const before = { text: fs.readFileSync(file, 'utf8'), mtimeMs: fs.statSync(file).mtimeMs };
    const second = await runHippo(['daily-runner'], s.dir, s.env);
    expect(second.status).toBe(0);
    expect(second.stdout).not.toContain('Dropped');
    expect({ text: fs.readFileSync(file, 'utf8'), mtimeMs: fs.statSync(file).mtimeMs }).toEqual(before);
  });

  it.skipIf(process.platform !== 'win32' && process.getuid?.() === 0)(
    'keeps the list and warns when the write is refused',
    async () => {
      registerWorkspace(s.globalRoot, s.proj);
      listThenRemove('gone');
      const file = workspaceRegistryPath(s.globalRoot);
      const before = fs.readFileSync(file, 'utf8');
      expect(listRegisteredWorkspaces(s.globalRoot)).toHaveLength(2);

      fs.chmodSync(file, 0o444);
      const restore = busyAfterFirstRead(file);
      try {
        const run = await runHippo(['daily-runner'], s.dir, s.env);
        expect(run.status).toBe(0);
        expect(run.stdout).not.toContain('Dropped');
        expect(run.stdout).toContain('Running daily maintenance across 2 registered workspaces...');
        expect(run.stderr).toContain('could not drop workspaces whose folders are gone');
      } finally {
        restore();
        fs.chmodSync(file, 0o644);
      }
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
    },
  );
});
