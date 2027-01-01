// A repository with a hippo store, its linked Git worktrees, and the chats that save and read there.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { JsonValue } from '../../src/base/util/json.js';
import { folder, machine, moveFolder, type Machine } from './client-folders.js';
import { loadAllEntries } from './root-forms.js';
import { initTestStore } from './store-template.js';

export const git = (cwd: string, ...args: string[]): void =>
  void execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd, stdio: 'pipe' });

/** A repository with one commit. */
export function repository(m: Machine, ...at: string[]): string {
  const dir = folder(m, ...at);
  git(dir, 'init', '-q');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'start');
  return dir;
}

export function addWorktree(main: string, at: string, branch = path.basename(at)): string {
  git(main, 'worktree', 'add', '-q', '-b', branch, at);
  return at;
}

function commitFile(root: string, file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
  git(root, 'add', '-f', file);
  git(root, 'commit', '-qm', file);
}

export interface Setup {
  /** The worktree lies in the repository, as `claude --worktree` makes it; else beside it. */
  readonly inside?: boolean;
  /** `.hippo` is in Git, as the Markdown copies are, so a worktree gets the folder with no database. */
  readonly copies?: boolean;
  /** The folder of the repository that holds the store, and that the chat runs in. */
  readonly sub?: string;
  readonly store?: false;
  readonly submodule?: true;
  readonly remote?: true;
  readonly branch?: string;
}

/** A project of the repository `alder/reports` and a linked worktree of it. */
export function worktreeLayout(m: Machine, setup: Setup = {}) {
  const root = repository(m, 'alder', 'reports');
  const sub = setup.sub ?? '';
  const main = path.join(root, sub);
  if (sub) commitFile(root, `${sub}/readme.txt`, 'tracked, so a worktree has this folder\n');
  if (setup.copies) commitFile(root, '.hippo/.gitignore', '*.db*\n');
  if (setup.remote) git(root, 'remote', 'add', 'origin', 'https://github.com/alder/reports.git');
  if (setup.submodule) {
    const lib = repository(m, 'alder', 'lib-source');
    git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib');
    git(root, 'commit', '-qm', 'lib');
  }
  const store = path.join(main, '.hippo');
  if (setup.store !== false) initTestStore(store);
  const at = setup.inside ? path.join(root, '.claude', 'worktrees', 'x') : path.join(m.base, 'alder', 'x');
  const tree = addWorktree(root, at, setup.branch);
  return { root, main, store, tree, cwd: path.join(tree, sub) };
}

/** A worktree of `alder/reports` below the store of another project, which has `rule` in the home store. */
export async function belowAnotherProject(m: Machine, rule: string) {
  const other = repository(m, 'birch', 'menus');
  // Typed while that project had no store yet, so the rule is in the home store under its name.
  await typedIn(m, other, `From now on, ${rule}`);
  initTestStore(path.join(other, '.hippo'));
  const { main } = worktreeLayout(m);
  return { main, other, tree: addWorktree(main, path.join(other, 'x'), 'below') };
}

let chats = 0;

/** Ends a Claude Code session in `cwd` in which the person typed `messages`. */
export async function typedIn(m: Machine, cwd: string, ...messages: string[]): Promise<void> {
  const id = `chat-${++chats}`;
  const file = path.join(m.base, `${id}.jsonl`);
  const lines = messages.map((content) => JSON.stringify({ type: 'user', message: { role: 'user', content } }));
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  const log = path.join(m.base, `${id}.log`);
  await m.hippo(cwd, ['__session-end-worker', '--transcript', file, '--log-file', log, '--session-id', id]);
}

/** Ends a Claude Code session in `cwd` that changed `file`. */
export async function editedIn(m: Machine, cwd: string, file: string): Promise<void> {
  const id = `chat-${++chats}`;
  const transcript = path.join(m.base, `${id}.jsonl`);
  const line = (type: string, content: JsonValue) => JSON.stringify({ type, cwd, message: { role: type, content } });
  const lines = [
    line('user', 'fix the rates'),
    line('assistant', [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: file } }]),
    line('user', [{ type: 'tool_result', tool_use_id: 'e1', content: 'done' }]),
  ];
  fs.writeFileSync(transcript, `${lines.join('\n')}\n`);
  const log = path.join(m.base, `${id}.log`);
  await m.hippo(cwd, ['__session-end-worker', '--transcript', transcript, '--log-file', log, '--session-id', id]);
}

/** The line of changed files of each session digest in the store at `root`. */
export const changedLines = (root: string): string[] =>
  loadAllEntries(root, 'default').flatMap((row) => row.content.match(/^Changed: .*/m) ?? []);

/** What a new chat in `cwd` gets at its start. */
export function chatStart(m: Machine, cwd: string): Promise<string> {
  const hook = { session_id: 'next', cwd, hook_event_name: 'SessionStart', source: 'startup' };
  return m.hippo(cwd, ['session-rules'], JSON.stringify(hook));
}

/** How many rows of the store at `root` hold `words`; none where there is no database. */
export function held(root: string, words: string): number {
  if (!fs.existsSync(path.join(root, 'hippo.db'))) return 0;
  return loadAllEntries(root, 'default').filter((row) => row.content.includes(words)).length;
}

/** Where a chat runs, the store that must hold its rule, and the stores that must not. */
export type Kept = (m: Machine) => Promise<readonly [cwd: string, holds: string, others: string[]]>;

export const KEPT_STORES: readonly [string, Kept][] = [
  [
    'a worktree with a database of its own',
    async (m) => {
      const { tree, store } = worktreeLayout(m);
      initTestStore(path.join(tree, '.hippo'));
      return [tree, path.join(tree, '.hippo'), [store, m.globalRoot]];
    },
  ],
  [
    'a folder with a copied .git file of a worktree',
    async (m) => {
      const { tree, store } = worktreeLayout(m);
      const copy = folder(m, 'birch', 'shipped');
      fs.copyFileSync(path.join(tree, '.git'), path.join(copy, '.git'));
      return [copy, m.globalRoot, [store]];
    },
  ],
  [
    'a submodule in a linked worktree',
    async (m) => {
      const { tree, store } = worktreeLayout(m, { submodule: true });
      git(tree, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init');
      return [path.join(tree, 'lib'), m.globalRoot, [store]];
    },
  ],
  [
    'the empty folder of a submodule whose main checkout has a store',
    async (m) => {
      const { root, tree, store } = worktreeLayout(m, { submodule: true });
      initTestStore(path.join(root, 'lib', '.hippo'));
      return [path.join(tree, 'lib'), m.globalRoot, [path.join(root, 'lib', '.hippo'), store]];
    },
  ],
  [
    'a worktree of a submodule',
    async (m) => {
      const { root, store } = worktreeLayout(m, { submodule: true });
      const tree = addWorktree(path.join(root, 'lib'), path.join(m.base, 'alder', 'lib-tree'));
      return [tree, m.globalRoot, [store]];
    },
  ],
  [
    'a worktree of a bare repository',
    async (m) => {
      const bare = folder(m, 'cedar');
      git(bare, 'clone', '-q', '--bare', repository(m, 'cedar-source'), '.bare');
      fs.writeFileSync(path.join(bare, '.git'), 'gitdir: ./.bare\n');
      initTestStore(path.join(bare, '.hippo'));
      const tree = addWorktree(bare, path.join(m.base, 'cedar-tree'));
      return [tree, m.globalRoot, [path.join(bare, '.hippo')]];
    },
  ],
  [
    'a worktree whose main checkout is deleted',
    async (m) => {
      const { root, tree } = worktreeLayout(m);
      fs.rmSync(root, { recursive: true });
      return [tree, m.globalRoot, []];
    },
  ],
  [
    'a worktree whose main checkout is moved',
    async (m) => {
      const { root, tree } = worktreeLayout(m);
      await moveFolder(root, path.join(m.base, 'alder', 'papers'));
      return [tree, m.globalRoot, [path.join(m.base, 'alder', 'papers', '.hippo')]];
    },
  ],
];

/** The rows that one message leaves in the project's store and in the home store. */
export async function rowsOfOneMessage(
  message: string,
  words: string,
  inTree: boolean,
  off: boolean,
): Promise<number[]> {
  const m = machine();
  initTestStore(m.globalRoot);
  const { main, store, cwd } = worktreeLayout(m);
  if (off) fs.writeFileSync(path.join(store, 'config.json'), '{"capture":{"userMessages":false}}');
  await typedIn(m, inTree ? cwd : main, message);
  return [held(store, words), held(m.globalRoot, words)];
}
