import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertCallerProject, MAX_PROJECT_ALIASES } from '../../src/base/scope/project-identity.js';
import { findHippoStoreDir, getHippoRoot, resolveProjectIdentity } from '../../src/host/project-identity.js';
import { BadRequestError } from '../../src/base/errors/api-errors.js';
import { MAX_ID_LEN } from '../../src/base/util/limits.js';
import { PRIVATE_DIR } from '../../src/host/private-dir.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';

let tmpRoot: string;
let home: string;

function mkdirs(...segments: string[]): string {
  const p = path.join(tmpRoot, ...segments);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-pid-'));
  home = mkdirs('home');
  // The global store lives in the home dir, like ~/.hippo on a real machine.
  fs.mkdirSync(path.join(home, '.hippo'), PRIVATE_DIR);
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** The id a folder has where only its name says which project it is. */
const folderId = (name: string): RegExp => new RegExp(`^${name}~[0-9a-f]{8}$`);

describe('resolveProjectIdentity', () => {
  it('resolves a project by its .hippo directory', () => {
    const proj = mkdirs('home', 'my-app');
    fs.mkdirSync(path.join(proj, '.hippo'), PRIVATE_DIR);
    const id = resolveProjectIdentity(proj, { homeDir: home });
    const sharedName = id.sharedName!;
    expect(sharedName).toMatch(folderId('my-app'));
    expect(id).toEqual({
      root: fs.realpathSync.native(proj),
      name: 'my-app',
      legacyName: 'my-app',
      aliases: [sharedName],
      sharedName,
      isHome: false,
    });
  });

  it('resolves from a nested subdirectory to the nearest .hippo ancestor', () => {
    const proj = mkdirs('home', 'my-app');
    fs.mkdirSync(path.join(proj, '.hippo'), PRIVATE_DIR);
    const nested = mkdirs('home', 'my-app', 'src', 'deep');
    const id = resolveProjectIdentity(nested, { homeDir: home });
    expect(id.name).toBe('my-app');
    expect(id.isHome).toBe(false);
  });

  it('falls back to the git root when no .hippo exists', () => {
    const proj = mkdirs('home', 'git-only');
    fs.mkdirSync(path.join(proj, '.git'));
    const nested = mkdirs('home', 'git-only', 'src');
    const id = resolveProjectIdentity(nested, { homeDir: home });
    expect(id.name).toMatch(folderId('git-only'));
    expect(id.isHome).toBe(false);
  });

  it('prefers .hippo over a nearer .git', () => {
    const outer = mkdirs('home', 'mono');
    fs.mkdirSync(path.join(outer, '.hippo'), PRIVATE_DIR);
    const inner = mkdirs('home', 'mono', 'vendored');
    fs.mkdirSync(path.join(inner, '.git'));
    const id = resolveProjectIdentity(inner, { homeDir: home });
    expect(id.name).toBe('mono');
  });

  it('treats a .git worktree FILE as a git marker', () => {
    const proj = mkdirs('home', 'wt');
    fs.writeFileSync(path.join(proj, '.git'), 'gitdir: elsewhere\n');
    const id = resolveProjectIdentity(proj, { homeDir: home });
    expect(id.name).toMatch(folderId('wt'));
  });

  it('names a linked worktree after its main checkout, so worktrees share one project', () => {
    const main = mkdirs('home', 'repo');
    const link = mkdirs('home', 'repo', '.git', 'worktrees', 'repo-wt');
    fs.writeFileSync(path.join(link, 'commondir'), '../..\n');
    const wt = mkdirs('home', 'repo-wt');
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${link}\n`);
    const id = resolveProjectIdentity(mkdirs('home', 'repo-wt', 'src'), { homeDir: home });
    const { name } = resolveProjectIdentity(main, { homeDir: home });
    expect(name).toMatch(folderId('repo'));
    expect(id).toEqual({
      root: fs.realpathSync.native(wt),
      name,
      legacyName: 'repo',
      aliases: ['repo'],
      sharedName: name,
      isHome: false,
    });
  });

  it('follows a relative gitdir, and names a bare repo worktree after the repo without .git', () => {
    const link = mkdirs('home', 'tool.git', 'worktrees', 'main');
    fs.writeFileSync(path.join(link, 'commondir'), '../..\n');
    const wt = mkdirs('home', 'tool-main');
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.relative(wt, link)}\n`);
    expect(resolveProjectIdentity(wt, { homeDir: home }).name).toMatch(folderId('tool'));
  });

  it('keeps the name of a worktree that has its own .hippo store, since its rows carry that name', () => {
    const link = mkdirs('home', 'repo', '.git', 'worktrees', 'repo-wt');
    fs.writeFileSync(path.join(link, 'commondir'), '../..\n');
    const wt = mkdirs('home', 'repo-wt');
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${link}\n`);
    fs.mkdirSync(path.join(wt, '.hippo'), PRIVATE_DIR);
    expect(resolveProjectIdentity(wt, { homeDir: home }).name).toBe('repo-wt');
  });

  it('keeps a submodule, whose git dir has no commondir, as its own project', () => {
    const modDir = mkdirs('home', 'parent', '.git', 'modules', 'sub');
    const sub = mkdirs('home', 'parent', 'sub');
    fs.writeFileSync(path.join(sub, '.git'), `gitdir: ${path.relative(sub, modDir)}\n`);
    expect(resolveProjectIdentity(sub, { homeDir: home }).name).toMatch(folderId('sub'));
  });

  it('home itself is never a project despite containing .hippo (the global store)', () => {
    const id = resolveProjectIdentity(home, { homeDir: home });
    expect(id.isHome).toBe(true);
    expect(id.name).toBe('');
  });

  it('a markerless directory under home resolves to the home identity', () => {
    const misc = mkdirs('home', 'documents', 'notes');
    const id = resolveProjectIdentity(misc, { homeDir: home });
    expect(id.isHome).toBe(true);
    expect(id.name).toBe('');
  });

  it('the walk from a child project does not treat home/.hippo as a project marker', () => {
    // No .hippo/.git in the project dir itself; home/.hippo must not win.
    const bare = mkdirs('home', 'bare-project');
    const id = resolveProjectIdentity(bare, { homeDir: home });
    expect(id.isHome).toBe(true);
  });

  it('a markerless directory outside home is not a project (user-global, empty name)', () => {
    const outside = mkdirs('elsewhere', 'scratch');
    const id = resolveProjectIdentity(outside, { homeDir: home, stopDir: tmpRoot });
    expect(id.isHome).toBe(false);
    expect(id.name).toBe('');
    expect(id.root).toBe(fs.realpathSync.native(outside));
  });

  it('ends the walk at the temp root unchecked, so markers above it never name a sandbox', () => {
    const tmp = mkdirs('outer', 'tmp');
    fs.mkdirSync(path.join(tmpRoot, 'outer', '.hippo'), PRIVATE_DIR);
    fs.mkdirSync(path.join(tmpRoot, 'outer', '.git'));
    const plain = mkdirs('outer', 'tmp', 'plain');
    const repo = mkdirs('outer', 'tmp', 'repo');
    fs.mkdirSync(path.join(repo, '.git'));
    expect(resolveProjectIdentity(plain, { homeDir: home }).name).toBe('outer');
    vi.stubEnv('TMPDIR', tmp);
    vi.stubEnv('TEMP', tmp);
    vi.stubEnv('TMP', tmp);
    expect(resolveProjectIdentity(plain, { homeDir: home }).name).toBe('');
    expect(resolveProjectIdentity(repo, { homeDir: home }).name).toMatch(folderId('repo'));
  });

  it('lowercases the project name', () => {
    const proj = mkdirs('home', 'MyApp');
    fs.mkdirSync(path.join(proj, '.hippo'), PRIVATE_DIR);
    const id = resolveProjectIdentity(proj, { homeDir: home });
    expect(id.name).toBe('myapp');
  });

  it('caches by input path only when no test homeDir is injected', () => {
    const proj = mkdirs('home', 'cached-app');
    fs.mkdirSync(path.join(proj, '.hippo'), PRIVATE_DIR);
    const first = resolveProjectIdentity(proj, { homeDir: home });
    // Remove the marker; an uncached resolve must now differ.
    fs.rmdirSync(path.join(proj, '.hippo'));
    const second = resolveProjectIdentity(proj, { homeDir: home });
    expect(first.name).toBe('cached-app');
    expect(second.isHome).toBe(true);
  });

  const junctionIt = process.platform === 'win32' ? it : it.skip;
  junctionIt('resolves a junction alias to the same identity as the real path', () => {
    const proj = mkdirs('home', 'real-app');
    fs.mkdirSync(path.join(proj, '.hippo'), PRIVATE_DIR);
    const alias = path.join(tmpRoot, 'alias-app');
    fs.symlinkSync(proj, alias, 'junction');
    const viaAlias = resolveProjectIdentity(alias, { homeDir: home });
    const viaReal = resolveProjectIdentity(proj, { homeDir: home });
    expect(viaAlias.root).toBe(viaReal.root);
    expect(viaAlias.name).toBe('real-app');
  });
});

describe('the store a linked worktree reads', () => {
  /** A worktree at `wt` of the checkout whose git dir is `common`, linked both ways as `git worktree add` does. */
  function link(common: string[], wt: string[], opts: { back?: string; relative?: boolean } = {}): string {
    const dir = mkdirs(...common, 'worktrees', wt[wt.length - 1]);
    const folder = mkdirs(...wt);
    const marker = path.join(folder, '.git');
    fs.writeFileSync(marker, `gitdir: ${dir}\n`);
    fs.writeFileSync(path.join(dir, 'commondir'), '../..\n');
    fs.writeFileSync(
      path.join(dir, 'gitdir'),
      `${opts.back ?? (opts.relative ? path.relative(dir, marker) : marker)}\n`,
    );
    return folder;
  }
  const storeAt = (...segments: string[]): string => fs.realpathSync.native(mkdirs(...segments, '.hippo'));
  const find = (cwd: string): string | null => findHippoStoreDir(cwd, { homeDir: home, stopDir: tmpRoot });

  it.each([false, true])(
    "is the main checkout's, from the worktree and its subfolders (relative link back: %s)",
    (relative) => {
      const store = storeAt('home', 'repo');
      const wt = link(['home', 'repo', '.git'], ['away', 'wt'], { relative });
      expect(find(wt)).toBe(store);
      expect(find(mkdirs('away', 'wt', 'src', 'deep'))).toBe(store);
    },
  );

  it('is that of its own repo when two repos have worktrees side by side', () => {
    const [one, two] = ['one', 'two'].map((repo) => {
      const store = storeAt('home', repo);
      return [find(link(['home', repo, '.git'], ['away', `${repo}-wt`])), store];
    });
    expect([one[0], two[0]]).toEqual([one[1], two[1]]);
    expect(one[0]).not.toBe(two[0]);
  });

  it.each([
    ['repo.git', ['home', 'repo.git'], ['home', 'repo.git']],
    ['repo/.bare', ['home', 'repo', '.bare'], ['home', 'repo']],
  ])('starts at the repo folder of a bare %s', (_layout, common, holder) => {
    const store = storeAt(...holder);
    expect(find(link(common, ['away', 'wt']))).toBe(store);
  });

  it('is its own when it has one', () => {
    storeAt('home', 'repo');
    const wt = link(['home', 'repo', '.git'], ['away', 'wt']);
    const own = storeAt('away', 'wt');
    expect(find(wt)).toBe(own);
  });

  it('is none when the main checkout has none, so init makes one in the worktree', () => {
    const wt = link(['home', 'repo', '.git'], ['away', 'wt']);
    expect(find(wt)).toBeNull();
    expect(getHippoRoot(wt, { homeDir: home, stopDir: tmpRoot })).toBe(path.join(fs.realpathSync.native(wt), '.hippo'));
  });

  it('is never the global store of a dotfiles repo at home', () => {
    expect(find(link(['home', '.git'], ['away', 'wt']))).toBeNull();
  });

  it('is not taken for a submodule or a separate git dir', () => {
    storeAt('home', 'repo');
    const gitDir = mkdirs('home', 'repo', '.git', 'modules', 'sub');
    const sub = mkdirs('away', 'sub');
    fs.writeFileSync(path.join(sub, '.git'), `gitdir: ${gitDir}\n`);
    expect(find(sub)).toBeNull();
  });

  it.each([
    ['names no git dir', 'junk\n'],
    ['dangles', 'gitdir: ../nowhere/worktrees/x\n'],
  ])('is none, with no error, when the .git file %s', (_why, pointer) => {
    const wt = mkdirs('away', 'wt');
    fs.writeFileSync(path.join(wt, '.git'), pointer);
    expect(find(wt)).toBeNull();
  });

  it.each(['commondir', 'gitdir'])("is none, with no error, when the link's %s cannot be read", (file) => {
    storeAt('home', 'repo');
    const wt = link(['home', 'repo', '.git'], ['away', 'wt']);
    const unreadable = path.join(tmpRoot, 'home', 'repo', '.git', 'worktrees', 'wt', file);
    fs.rmSync(unreadable);
    fs.mkdirSync(unreadable);
    expect(find(wt)).toBeNull();
  });

  it('is none when the link back names another worktree, as for a .git file copied from one', () => {
    storeAt('home', 'repo');
    const wt = link(['home', 'repo', '.git'], ['away', 'wt']);
    const copy = mkdirs('away', 'copy');
    fs.copyFileSync(path.join(wt, '.git'), path.join(copy, '.git'));
    expect(find(copy)).toBeNull();
  });

  const symlinkIt = process.platform === 'win32' ? it.skip : it;
  symlinkIt("is none when the .git is a symlink to a worktree's .git file", () => {
    storeAt('home', 'repo');
    const wt = link(['home', 'repo', '.git'], ['away', 'wt']);
    const other = mkdirs('away', 'other');
    fs.symlinkSync(path.join(wt, '.git'), path.join(other, '.git'));
    expect(find(other)).toBeNull();
  });

  it("is none when a folder brings its own link that points at another repo's git dir", () => {
    storeAt('home', 'repo');
    mkdirs('home', 'repo', '.git', 'worktrees');
    const wt = link(['away', 'archive', 'fake'], ['away', 'archive']);
    const dir = path.join(wt, 'fake', 'worktrees', 'archive');
    fs.writeFileSync(path.join(dir, 'commondir'), `${path.join(tmpRoot, 'home', 'repo', '.git')}\n`);
    expect(find(wt)).toBeNull();
  });
});

describe('a store made after its folder was walked', () => {
  it("names its folder's project as a fresh walk does once it exists, whatever the walk before it found", async () => {
    const layout = both(arr(pick(['api', 'web', 'svc', 'tools']), 1, 3), int(0, 3));
    let n = 0;
    await forAll(0x4303, 5, layout, async ([segments, gitAt]) => {
      const run = `run${n++}`;
      const folder = mkdirs(run, ...segments);
      if (gitAt < segments.length) fs.mkdirSync(path.join(tmpRoot, run, ...segments.slice(0, gitAt + 1), '.git'));
      const store = sqliteStore(path.join(folder, '.hippo'));
      const before = (await store.folderFiles.home()).project;
      const walkedBefore = resolveProjectIdentity(folder);
      await store.folderFiles.ensure();
      const after = (await store.folderFiles.home()).project;
      expect([before, after]).toEqual([walkedBefore, resolveProjectIdentity(folder)]);
    });
  });
});

describe('the project name a write stamps as its origin', () => {
  it('returns the project name inside a project', () => {
    const proj = mkdirs('home', 'origin-app');
    fs.mkdirSync(path.join(proj, '.hippo'), PRIVATE_DIR);
    expect(resolveProjectIdentity(proj, { homeDir: home }).name).toBe('origin-app');
  });

  it('returns the empty string (user-global) at or under home with no markers', () => {
    expect(resolveProjectIdentity(home, { homeDir: home }).name).toBe('');
    const misc = mkdirs('home', 'downloads');
    expect(resolveProjectIdentity(misc, { homeDir: home }).name).toBe('');
  });
});

describe('assertCallerProject', () => {
  const aliases = (n: number): string[] => Array.from({ length: n }, (_, i) => `alias-${i}`);

  it('refuses a blank name, too many aliases and an overlong name or alias', () => {
    for (const project of [
      { name: '' },
      { name: '   ' },
      { name: 'acme/app', aliases: aliases(MAX_PROJECT_ALIASES + 1) },
      { name: 'x'.repeat(MAX_ID_LEN + 1) },
      { name: 'acme/app', aliases: ['y'.repeat(MAX_ID_LEN + 1)] },
    ]) {
      expect(() => assertCallerProject(project), JSON.stringify(project).slice(0, 60)).toThrow(BadRequestError);
    }
  });

  it('accepts a name with up to ten aliases', () => {
    expect(MAX_PROJECT_ALIASES).toBe(10);
    expect(() => assertCallerProject({ name: 'acme/app', aliases: aliases(10) })).not.toThrow();
    expect(() => assertCallerProject({ name: 'x'.repeat(MAX_ID_LEN) })).not.toThrow();
  });

  it('refuses a name or alias with capitals, padding, a colon or a control character rather than rewriting it', () => {
    for (const project of [
      { name: 'Acme/App' },
      { name: ' acme/app' },
      { name: 'acme/app ' },
      { name: 'acme:app' },
      { name: 'acme\napp' },
      { name: 'acme/app', aliases: ['App'] },
      { name: 'acme/app', aliases: ['a:b'] },
      { name: 'acme/app', aliases: ['a\tb'] },
    ]) {
      expect(() => assertCallerProject(project), JSON.stringify(project)).toThrow(BadRequestError);
    }
  });

  it('accepts the names the resolver gives: a remote id, a project file id, a folder name', () => {
    for (const project of [
      { name: 'github.com/acme/app', aliases: ['acme-app', 'app'] },
      { name: 'dev.azure.com/org/proj/repo', aliases: ['repo_1.2'] },
      { name: 'my app' },
    ]) {
      const before = JSON.stringify(project);
      expect(assertCallerProject(project), before).toBeUndefined();
      expect(JSON.stringify(project), 'the checked project is left as given').toBe(before);
    }
  });
});
