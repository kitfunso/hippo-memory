// What `hippo setup` tells a person of the projects an agent on this machine can read.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { initTestStore } from '../_helpers/store-template.js';

afterEach(() => vi.unstubAllEnvs());

/** `hippo <args>` on a machine whose global store holds `rows`, each a project and its note. */
async function machine(rows: ReadonlyArray<readonly [string, string, Partial<MemoryEntry>?]>) {
  const base = makeRoot('setup-projects', { init: false });
  const globalRoot = path.join(base, '.hippo');
  initTestStore(globalRoot);
  rows.forEach(([originProject, text, over], i) => {
    const at = new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString();
    writeEntry(globalRoot, { ...createMemory(text), created: at, originProject, ...over });
  });
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, base);
  vi.stubEnv('HIPPO_HOME', globalRoot);
  vi.stubEnv('HIPPO_SKIP_SCHEDULE', '1');
  fs.mkdirSync(path.join(base, 'work'));
  return async (...args: string[]): Promise<string> => {
    const r = await runInProcess(() => runCli(['node', 'hippo', ...args]));
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  };
}

const PRIVATE = { scope: 'slack:private:C1' };

it('names each project of the global store with its count and one note on one line, and how to keep them apart', async () => {
  const long = `the Friday pack of Cedar\ngoes out ${'late '.repeat(40)}`;
  const hippo = await machine([
    ['alder-reports', 'the claims list goes to the auditor'],
    ['alder-reports', 'a word said in a closed channel', PRIVATE],
    ['birch-reports', 'the menu goes to the kitchen'],
    ['cedar-reports', long],
    ['', 'commit messages are in plain words'],
  ]);
  for (const flags of [[], ['--dry-run']]) {
    const lines = (await hippo('setup', '--no-learn', '--no-schedule', ...flags)).split('\n');
    const at = lines.findIndex((line) => line.includes('can read the notes of 3 projects'));
    expect(lines.slice(at + 1, at + 5)).toEqual([
      expect.stringMatching(
        /^ {2}cedar-reports {2}1 memory, for example: the Friday pack of Cedar goes out .{1,40}\.\.\.$/,
      ),
      '  birch-reports  1 memory, for example: the menu goes to the kitchen',
      '  alder-reports  2 memories, for example: the claims list goes to the auditor',
      expect.stringContaining('HIPPO_HOME'),
    ]);
  }
  const listed = JSON.parse(await hippo('projects', '--global', '--json')).projects;
  expect(listed.map((p: { origin: string }) => p.origin).filter(Boolean)).toHaveLength(3);
});

it('prints nothing new when no project has shared a note', async () => {
  const hippo = await machine([['', 'commit messages are in plain words']]);
  const text = await hippo('setup', '--no-learn', '--no-schedule');
  expect(text).not.toMatch(/can read|HIPPO_HOME/);
});

it('ends as before when the global store cannot be read', async () => {
  const hippo = await machine([['alder-reports', 'the claims list goes to the auditor']]);
  fs.writeFileSync(path.join(process.env.HIPPO_HOME!, 'hippo.db'), 'no database');
  expect(await hippo('setup', '--no-learn', '--no-schedule')).toContain('Done.');
});
