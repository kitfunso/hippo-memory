/** `hippo import` of a text that a person rejected, replaced or invalidated: the note, or those lines of it, stay out. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli } from '../../src/cli.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { makeRoot } from '../_helpers/make-root.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';

const savedCwd = process.cwd();
let cwd: string;
let hippoRoot: string;
beforeEach(() => {
  cwd = makeRoot('import-cli', { init: false });
  mkdirSync(join(cwd, 'global-hippo'));
  hippoRoot = join(cwd, '.hippo');
  initTestStore(hippoRoot);
  vi.stubEnv('HIPPO_HOME', join(cwd, 'global-hippo'));
  vi.stubEnv('HIPPO_TENANT', 'default');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  process.chdir(cwd);
});
afterEach(() => {
  process.chdir(savedCwd);
});

const runVerb = (...args: string[]) => runInProcess(() => runCli(['node', 'hippo', ...args]));
const hippo = (...args: string[]) => runVerb('import', ...args);

const contents = (): string[] =>
  loadAllEntries(hippoRoot, 'default')
    .map((e) => e.content)
    .sort();

describe('hippo import of a note a person rejected, replaced or invalidated', () => {
  const RULE = 'Deploy the site from the staging branch';
  const KEPT = 'Tag each build before the deploy step';
  const reject = (value: string) => runVerb('reject', '--value', value, '--reason', 'out of date');

  it.each([
    ['--claude', RULE],
    ['--file', RULE],
    ['--cursor', RULE],
    ['--file', `## Deploy ${RULE}`],
  ])('%s refuses it behind its heading when "%s" was rejected', async (flag, value) => {
    await reject(value);
    writeFileSync(join(cwd, 'notes.md'), `## Deploy\n\n- ${RULE}\n- ${KEPT}\n`);
    for (const args of [['--dry-run'], []]) {
      const { stdout } = await hippo(flag, 'notes.md', ...args);
      expect(stdout).toMatch(/Imported: +1\n.*\n +Rejected \(tombstoned\): 1/);
    }
    expect(contents()).toEqual([`Deploy: ${KEPT}`]);
  });

  it('refuses the whole of a note whose cut at 1000 characters was rejected', async () => {
    const long = 'the winch needs oil every third day. '.repeat(50).trim();
    await reject(long.slice(0, 1000));
    writeFileSync(join(cwd, 'notes.txt'), long);
    expect((await hippo('notes.txt')).stdout).toMatch(/Rejected \(tombstoned\): 1/);
    expect(contents()).toEqual([]);
  });

  const DAY = 'Start of the day:\n  - grease the winch\n  - check the brake';
  const LEFT = 'Start of the day:\n  - check the brake';
  const live = () =>
    loadAllEntries(hippoRoot, 'default')
      .filter((e) => e.supersededBy === null)
      .map((e) => e.content);

  const importsOnceWithoutOneLine = async (flag: string, file: string) => {
    for (const [args, imported] of [
      [['--dry-run'], 1],
      [[], 1],
      [[], 0],
    ] as const) {
      const { stdout, stderr } = await hippo(flag, file, ...args);
      expect(stdout).toMatch(new RegExp(`Imported: +${imported}\n`));
      expect(stderr).toContain('1 rejected, replaced or invalidated line left out of longer notes.');
    }
  };

  it.each([
    ['--claude', 'notes.md', 'import:claude', ['imported', 'claude'], `Crane: ${LEFT}`],
    ['--file', 'notes.md', 'import:file', ['imported'], `Crane: ${LEFT}`],
    ['--cursor', 'notes.md', 'import:cursor', ['imported', 'cursor'], `Crane: ${LEFT}`],
    ['--cursor', '.cursorrules', 'import:cursor', ['imported', 'cursor'], `Crane: ${LEFT}`],
    ['--markdown', 'notes.md', 'import:markdown', ['imported', 'crane'], LEFT],
  ])('%s %s takes an item without the bullet that was rejected, once', async (flag, file, source, tags, left) => {
    // What 3.37.0 stored of the item, and the whole item as a later release did.
    for (const content of ['Start of the day:', 'check the brake', left.replace(LEFT, DAY)]) {
      writeEntry(hippoRoot, createMemory(content, { source, tags, confidence: 'observed' }));
    }
    await reject('grease the winch');
    writeFileSync(join(cwd, file), `## Crane\n- ${DAY}\n`);
    await importsOnceWithoutOneLine(flag, file);
    expect(live()).toEqual([left]);
  });

  const invalidate = (id: string) => ['invalidate', '--id', id];
  const supersede = (id: string) => ['supersede', id, 'oil the winch'];
  const OLD_ROWS = ['Start of the day:', 'grease the winch', 'check the brake'];
  const storeOld = (rows: readonly string[]) => {
    for (const content of rows) {
      writeEntry(
        hippoRoot,
        createMemory(content, { source: 'import:file', tags: ['imported'], confidence: 'observed' }),
      );
    }
  };
  const takeOut = async (content: string, verb: (id: string) => string[]) => {
    const { id } = loadAllEntries(hippoRoot, 'default').find((e) => e.content === content)!;
    expect((await runVerb(...verb(id))).status).toBe(0);
  };

  it.each([
    ['replaced', supersede, OLD_ROWS, ['oil the winch', `Crane: ${LEFT}`]],
    ['invalidated', invalidate, OLD_ROWS, ['grease the winch', `Crane: ${LEFT}`]],
    [
      'invalidated when it was the only one stored',
      invalidate,
      ['grease the winch'],
      ['grease the winch', `Crane: ${LEFT}`],
    ],
  ])('takes an item without the bullet that a person %s, once', async (_name, verb, rows, now) => {
    storeOld(rows);
    await takeOut('grease the winch', verb);
    writeFileSync(join(cwd, 'notes.md'), `## Crane\n- ${DAY}\n`);
    await importsOnceWithoutOneLine('--file', 'notes.md');
    expect(live()).toEqual(now);
  });

  it('skips an item when a person invalidated its only bullet', async () => {
    storeOld(['Crane checks', 'grease the winch']);
    await takeOut('grease the winch', invalidate);
    writeFileSync(join(cwd, 'notes.md'), '## Crane\n- Crane checks\n  - grease the winch\n');
    expect((await hippo('--file', 'notes.md')).stdout).toMatch(
      /Imported: +0\n +Skipped \(dedup\/noise\): +1\n(?! +Rejected)/,
    );
    expect(contents()).toEqual(['Crane checks', 'grease the winch']);
  });

  it.each([
    ['only the lead line is left', 'Crane checks\n  - grease the winch', ['grease the winch'], []],
    [
      'the line above is a rule of its own',
      'Never lift in a strong wind\n  - grease the winch',
      ['grease the winch'],
      ['Crane: Never lift in a strong wind'],
    ],
    [
      'its lead line was rejected too',
      DAY,
      ['## Crane Start of the day:'],
      ['Crane: - grease the winch\n  - check the brake'],
    ],
    ['the whole of it was rejected too', DAY, ['grease the winch', DAY], []],
    ['the row ends inside a code block', 'Run this:\n  ```\n  npm ci\n  ```', ['Run this: ``` npm ci ```'], []],
    ['no bullet of it was', DAY, ['grease the crane'], [`Crane: ${DAY}`]],
  ])('--file with an item of which a part was rejected: %s', async (_name, item, values, stored) => {
    for (const value of values) await reject(value);
    writeFileSync(join(cwd, 'notes.md'), `## Crane\n- ${item}\n`);
    const { stdout } = await hippo('--file', 'notes.md');
    if (stored.length === 0) expect(stdout).toMatch(/Rejected \(tombstoned\): 1/);
    expect(contents()).toEqual(stored);
  });

  it('--cursor refuses both rules of an old row that glued them, when that row was rejected', async () => {
    await reject('Write concise code here # Naming rules Use lowercase with dashes.');
    writeFileSync(
      join(cwd, '.cursorrules'),
      '# Style\n- Write concise code here\n# Naming rules\nUse lowercase with dashes.\n- Use pnpm for every install\n',
    );
    expect((await hippo('--cursor', '.cursorrules')).stdout).toMatch(/Rejected \(tombstoned\): 2/);
    expect(contents()).toEqual(['Naming rules: Use pnpm for every install']);
  });
});
