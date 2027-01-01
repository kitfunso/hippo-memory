// Which store a chat in a linked Git worktree reads and saves in, through the built CLI and real Git.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { checkout, folder, machine, moveFolder, type Machine } from '../_helpers/client-folders.js';
import {
  addWorktree,
  belowAnotherProject,
  changedLines,
  chatStart,
  editedIn,
  git,
  held,
  KEPT_STORES,
  rowsOfOneMessage,
  repository,
  typedIn,
  worktreeLayout,
  type Setup,
} from '../_helpers/linked-worktrees.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { initTestStore } from '../_helpers/store-template.js';

const WORDS = 'Please send the Friday pack';

const promptHook = (m: Machine, cwd: string): Promise<string> => {
  const hook = { session_id: 's1', cwd, hook_event_name: 'UserPromptSubmit', prompt: WORDS };
  return m.hippo(cwd, ['context', '--pinned-only', '--format', 'additional-context'], JSON.stringify(hook));
};

const contextTool = (m: Machine, cwd: string): Promise<string> => {
  const clientInfo = { name: 'test', version: '1' };
  const initialize = { protocolVersion: '2024-11-05', capabilities: {}, clientInfo };
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: initialize },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hippo_context', arguments: {} } },
  ];
  return m.hippo(cwd, ['mcp'], lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
};

/** Each way a chat gets a saved rule: at its start, with a prompt, by a command and by a tool. */
const WAYS = [chatStart, promptHook, (m: Machine, cwd: string) => m.hippo(cwd, ['recall', WORDS]), contextTool];

describe('a chat in a linked worktree', () => {
  const MAIN_RULE = 'always send the Friday pack twice';
  const TREE_RULE = 'never print the menu before noon';

  it.each<[string, Setup]>([
    ['beside the project', {}],
    ['inside it', { inside: true }],
    ['inside it, with `.hippo` text copies in Git', { inside: true, copies: true }],
    ['beside it, with `.hippo` text copies in Git', { copies: true }],
    ['a folder below the root whose twin has its own store', { sub: 'billing' }],
  ])('a worktree %s: a rule typed in either checkout shows in the other, and nowhere else', async (_at, setup) => {
    const m = machine();
    initTestStore(m.globalRoot);
    const { root, main, tree, cwd } = worktreeLayout(m, setup);
    await typedIn(m, main, `From now on, ${MAIN_RULE}`);
    expect(await chatStart(m, cwd)).toContain(MAIN_RULE);
    await typedIn(m, cwd, `From now on, ${TREE_RULE}`);
    git(root, 'worktree', 'remove', '--force', tree);
    const reads = [await chatStart(m, main), await chatStart(m, checkout(m, 'birch', 'reports'))];
    expect(reads.map((text) => [text.includes(MAIN_RULE), text.includes(TREE_RULE)])).toEqual([
      [true, true],
      [false, false],
    ]);
  });

  it('below the store of another project takes its own project, and no rule of that one', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const { main, tree, other } = await belowAnotherProject(m, TREE_RULE);
    await typedIn(m, main, `From now on, ${MAIN_RULE}`);
    const reads = [await chatStart(m, tree), await chatStart(m, other)];
    expect(reads.map((text) => [text.includes(MAIN_RULE), text.includes(TREE_RULE)])).toEqual([
      [true, false],
      [false, true],
    ]);
  });

  it.each<[string, Setup]>([
    ['beside the project', {}],
    ['inside it', { inside: true }],
  ])(
    '%s gets a session summary that names a changed file by its path there, as the main checkout does',
    async (_at, setup) => {
      const m = machine();
      initTestStore(m.globalRoot);
      const { main, store, tree } = worktreeLayout(m, setup);
      for (const at of [tree, main]) await editedIn(m, at, path.join(at, 'src', 'rates.ts'));
      expect(changedLines(store)).toEqual(['Changed: src/rates.ts', 'Changed: src/rates.ts']);
    },
  );

  it.each(KEPT_STORES)('%s keeps its store', async (_kind, build) => {
    const m = machine();
    initTestStore(m.globalRoot);
    const [cwd, holds, others] = await build(m);
    await typedIn(m, cwd, `From now on, ${TREE_RULE}`);
    expect(held(holds, TREE_RULE)).toBeGreaterThan(0);
    expect(others.map((root) => held(root, TREE_RULE))).toEqual(others.map(() => 0));
  });

  it('two worktrees that end a session at the same time lose no rule', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const { root, store, tree } = worktreeLayout(m);
    const reports = (at: string) => Array.from({ length: 20 }, (_, i) => `report ${at}-${i} in its drawer`);
    const rules = (at: string) => reports(at).map((report) => `From now on, always file ${report}`);
    const second = addWorktree(root, path.join(m.base, 'alder', 'y'));
    await Promise.all([typedIn(m, tree, ...rules('north')), typedIn(m, second, ...rules('south'))]);
    expect([...reports('north'), ...reports('south')].filter((report) => held(store, report) === 0)).toEqual([]);
  });

  it.each<[string, Setup]>([
    ['no remote and `.hippo` text copies in Git', { copies: true }],
    ['a remote and a store in a folder of the repository', { sub: 'billing', remote: true }],
  ])('%s: a rule that a worktree saved in the home store still shows there alone', async (_layout, setup) => {
    const m = machine();
    initTestStore(m.globalRoot);
    const { store, cwd } = worktreeLayout(m, { ...setup, store: false, branch: 'send-the-friday-pack' });
    // Saved while the main checkout had no `.hippo`, so under the names the worktree had then.
    const aside = `${store}-aside`;
    if (fs.existsSync(store)) await moveFolder(store, aside);
    await typedIn(m, cwd, `From now on, ${MAIN_RULE}`);
    if (fs.existsSync(aside)) await moveFolder(aside, store);
    initTestStore(store);
    expect(held(m.globalRoot, MAIN_RULE)).toBeGreaterThan(0);
    const shows = (at: string) => Promise.all(WAYS.map(async (way) => (await way(m, at)).includes(MAIN_RULE)));
    expect(await shows(cwd)).toEqual([true, true, true, true]);
    expect(await shows(checkout(m, 'birch', 'reports'))).toEqual([false, false, false, false]);
  });

  it.each([
    ['a plain message leaves no row', 'Please move to the green room', 'green room', [0, 0], true, false],
    ['a typed rule leaves the one row of the main checkout', MAIN_RULE, MAIN_RULE, [1, 0], false, true],
  ] as const)('with whole messages off, in a worktree %s', async (_name, text, words, want, inTree, off) => {
    const message = text === MAIN_RULE ? `From now on, ${text}` : text;
    expect(await rowsOfOneMessage(message, words, true, true)).toEqual(want);
    expect(await rowsOfOneMessage(message, words, inTree, off)).toEqual([1, 0]);
  });

  it('`hippo init` in a worktree reads in the note that only its branch has in Git', async () => {
    const m = machine();
    const { root, store, tree } = worktreeLayout(m, { copies: true });
    const note = createMemory(TREE_RULE);
    const file = path.join('.hippo', note.layer, `${note.id}.md`);
    fs.mkdirSync(path.dirname(path.join(tree, file)), { recursive: true });
    fs.writeFileSync(path.join(tree, file), serializeEntry(note));
    git(tree, 'add', '.hippo');
    git(tree, 'commit', '-qm', 'a note of a teammate');
    const init = ['init', '--no-hooks', '--no-schedule', '--no-learn', '--no-embeddings'];

    expect(await m.hippo(tree, init)).toContain('Read in 1 new memory file.');

    for (const cwd of [tree, root]) expect(await m.hippo(cwd, ['recall', TREE_RULE])).toContain(TREE_RULE);
    expect(await m.hippo(root, ['outcome', '--good'])).toContain('Applied positive outcome');
    await m.hippo(root, ['sleep', '--no-share']);
    expect(fs.existsSync(path.join(root, file))).toBe(false);
    // A copy of the file in the main checkout would stop this merge.
    git(root, 'merge', '-q', path.basename(tree));
    expect(await m.hippo(root, init)).not.toContain('Read in');
    expect(held(store, TREE_RULE)).toBe(1);
  });

  it('`hippo init` and `--scan` make no store in a worktree of a project that has one', async () => {
    const m = machine();
    const { root, tree, store } = worktreeLayout(m);
    const flags = ['--no-hooks', '--no-schedule', '--no-learn', '--no-embeddings'];
    expect(await m.hippo(tree, ['init', ...flags])).toContain(`Already initialized at ${store}`);
    const sub = folder(m, 'alder', 'x', 'src');
    await expect(m.hippo(sub, ['init', ...flags])).rejects.toThrow('Found a hippo store in a parent folder');
    const scan = path.join(m.base, 'scan');
    addWorktree(repository(m, 'scan', 'a'), path.join(scan, 'a-tree'));
    addWorktree(root, path.join(scan, 'of-outside'));
    addWorktree(repository(m, 'elsewhere'), path.join(scan, 'loose'));
    const said = await m.hippo(m.base, ['init', '--scan', scan, ...flags]);
    expect(said).toContain('Left out 2 worktrees. A worktree uses the store of its main checkout.');
    const dirs = [tree, ...['a', 'a-tree', 'of-outside', 'loose'].map((name) => path.join(scan, name))];
    expect(dirs.map((dir) => fs.existsSync(path.join(dir, '.hippo')))).toEqual([false, true, false, false, true]);
  });
});
