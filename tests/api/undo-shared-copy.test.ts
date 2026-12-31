import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { auditRowsOn } from '../_helpers/audit-rows.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeStore } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { writeEntry } = sessionPerTest();

const OLD = 'the alder release needs two approvals and a signed tag';
const NEW = 'the alder release needs one approval';
const FACT = 'alder releases wait for a second approval';

let base: string;
let root: string;
let home: string;
beforeEach(() => {
  ({ base, root } = makeStore('undo-copy'));
  ({ root: home } = makeStore('undo-copy-global'));
});

const cli = (...args: string[]) => runCliAs(args, { cwd: base, env: { ...process.env, HIPPO_HOME: home } });
const texts = (at: string) =>
  loadAllEntries(at, 'default')
    .map((row) => row.content)
    .sort();

function add(content: string, fields: Partial<MemoryEntry> = {}): string {
  const row = { ...createMemory(content), ...fields };
  writeEntry(root, row);
  return row.id;
}

async function replace(id: string, text = NEW): Promise<string> {
  return /→ (\S+)/.exec((await cli('supersede', id, text)).stdout)![1]!;
}

it('removes the wrong copy and prints a working command to share the old note again', async () => {
  const old = add(OLD);
  const fact = add(FACT, { extractedFrom: old, confidence: 'inferred', layer: Layer.Semantic });
  for (const id of [old, fact]) await cli('share', id, '--force');
  expect(texts(home)).toEqual([FACT, OLD].sort());
  const newId = await replace(old);
  expect(texts(home)).toEqual([]);
  await cli('share', newId, '--force');

  const done = await cli('supersede', '--undo', newId);

  expect(done).toMatchObject({ status: 0, stderr: '' });
  const command = `hippo share ${old} --force`;
  expect(done.stdout).toContain(`If ${old} was shared with your other projects, share it again: ${command}`);
  expect(texts(home)).toEqual([]);
  expect((await cli(...command.split(' ').slice(1))).status).toBe(0);
  expect(texts(home)).toEqual([OLD]);
  const log = JSON.stringify([root, home].flatMap((at) => onHandle(at, (db) => auditRowsOn(db))));
  expect(log).not.toMatch(/approval/);
});

it('prints no sharing command when there is no global store', async () => {
  const id = await replace(add(OLD));
  const done = await runCliAs(['supersede', '--undo', id], {
    cwd: base,
    env: { ...process.env, HIPPO_HOME: join(base, 'absent') },
  });
  expect(done.status).toBe(0);
  expect(done.stdout).not.toContain('hippo share');
});

it('shares nothing and says why after a second replacement of the same note', async () => {
  const old = add(OLD);
  await cli('share', old, '--force');
  await cli('forget', await replace(old));
  const last = await replace(old, 'the alder release needs no approval');
  const done = await cli('supersede', '--undo', last);
  expect(done).toMatchObject({ status: 1, stdout: '' });
  expect(done.stderr).toContain(`${old} had been replaced once before that`);
  expect(texts(home)).toEqual([]);
});
