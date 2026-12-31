/** `hippo export --project <name>` through the CLI entry: which rows come out, and the names it refuses. */
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { initTestStore } from '../_helpers/store-template.js';

const { writeEntry } = sessionPerTest();

const EACH = 50;
const savedCwd = process.cwd();
let cwd: string;
let local: string;
let shared: string;

beforeEach(() => {
  cwd = makeRoot('export-project', { init: false });
  local = join(cwd, '.hippo');
  shared = join(cwd, 'global-hippo');
  mkdirSync(shared);
  initTestStore(local);
  vi.stubEnv('HIPPO_HOME', shared);
  vi.stubEnv('HIPPO_TENANT', 'default');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  process.chdir(cwd);
});
afterEach(() => {
  process.chdir(savedCwd);
});

const hippo = (...args: string[]) => runInProcess(() => runCli(['node', 'hippo', ...args]));

/** 50 notes of alder and of birch, one of a longer name, one that belongs to every project and one with no name. */
function seed(root: string): void {
  const add = (text: string, originProject: string | null) =>
    writeEntry(root, { ...createMemory(text), originProject });
  for (let nth = 0; nth < EACH; nth++) {
    add(`alder note ${nth}`, 'alder');
    add(`birch note ${nth}`, 'birch');
  }
  add('alder-app note', 'alder-app');
  add('everywhere note', '');
  add('nameless note', null);
}

const notesIn = (output: string): Record<string, number> => {
  const words = [...output.matchAll(/\b(alder|birch|alder-app|everywhere|nameless) note\b/g)].map((m) => m[1]);
  return Object.fromEntries([...new Set(words)].map((word) => [word, words.filter((w) => w === word).length]));
};

const FORMATS = [
  ['json', []],
  ['markdown', ['--format', 'markdown']],
] as const;
const STORES = [
  ['the project store', [], () => local],
  ['the global store', ['--global'], () => shared],
] as const;
const CASES = STORES.flatMap(([where, inStore, root]) =>
  FORMATS.map(([format, inFormat]) => [format, where, [...inStore, ...inFormat], root] as const),
);

describe('hippo export --project', () => {
  it.each(CASES)('writes all of that project and nothing else as %s from %s', async (_format, _where, flags, root) => {
    seed(root());
    const { status, stdout } = await hippo('export', '--project', 'alder', ...flags);
    expect([status, notesIn(stdout)]).toEqual([0, { alder: EACH }]);
  });

  it('writes the same rows to a file', async () => {
    seed(local);
    const { status } = await hippo('export', 'out.md', '--project', 'birch');
    expect([status, notesIn(readFileSync(join(cwd, 'out.md'), 'utf8'))]).toEqual([0, { birch: EACH }]);
  });

  it.each([
    ['an unknown name', ['--project', 'cedar'], '"cedar" in this store'],
    ['an unknown name in the global store', ['--global', '--project', 'cedar'], 'projects list --global'],
    ['a name in other capitals', ['--project', 'Alder'], '"Alder" in this store'],
    ['the start of a name', ['--project', 'ald'], '"ald" in this store'],
    ['no name', ['--project'], '--project requires a value'],
    ['an empty name', ['--project='], '--project needs a project name'],
    ['a blank name', ['--project', '  '], '--project needs a project name'],
  ])('refuses %s and writes nothing', async (_name, flags, said) => {
    seed(local);
    seed(shared);
    const { status, stdout, stderr } = await hippo('export', 'out.json', ...flags);
    expect([status, notesIn(stdout), existsSync(join(cwd, 'out.json'))]).toEqual([1, {}, false]);
    expect(stderr).toContain(said);
  });

  it('makes no global store when there is none', async () => {
    const { status, stderr } = await hippo('export', '--global');
    expect([status, readdirSync(shared)]).toEqual([1, []]);
    expect(stderr).toContain('No global hippo store');
  });

  it('without the option writes every note of the store it names', async () => {
    seed(local);
    writeEntry(shared, { ...createMemory('alder-app note'), originProject: 'alder-app' });
    const all = { alder: EACH, birch: EACH, 'alder-app': 1, everywhere: 1, nameless: 1 };
    expect(notesIn((await hippo('export')).stdout)).toEqual(all);
    expect(notesIn((await hippo('export', '--global')).stdout)).toEqual({ 'alder-app': 1 });
  });
});
