/** `hippo import` of a text that a person rejected: the note stays out. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli } from '../../src/cli.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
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

describe('hippo import of a note a person rejected', () => {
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

  it('keeps an item of which only one bullet was rejected', async () => {
    await reject('grease the winch');
    writeFileSync(join(cwd, 'notes.md'), '## Crane\n- Start of the day:\n  - grease the winch\n  - check the brake\n');
    await hippo('--file', 'notes.md');
    expect(contents()).toEqual(['Crane: Start of the day:\n  - grease the winch\n  - check the brake']);
  });
});
