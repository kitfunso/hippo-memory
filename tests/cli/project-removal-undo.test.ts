/** `hippo projects remove <name> --undo`: what comes back, and when nothing may. */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { expect, it } from 'vitest';
import { copyOf, projectWorld } from '../_helpers/project-removal-world.js';
import { makeRoot } from '../_helpers/make-root.js';
import { storeTables } from '../_helpers/store-contents.js';
import { initTestStore } from '../_helpers/store-template.js';
import { onHandle } from '../_helpers/test-session.js';

const { at, hippo, note, state, settled, readEntry } = projectWorld();

const remove = (...flags: string[]) => hippo('projects', 'remove', 'alder', ...flags);
const undo = () => remove('--undo', '--apply');

async function ok(done: ReturnType<typeof remove>): Promise<string> {
  const { status, stdout, stderr } = await done;
  expect([status, stderr]).toEqual([0, '']);
  return stdout;
}

/** Every undo file under the home store, by its path there. */
function undoFiles(): Record<string, string> {
  const root = join(at.shared, 'undo');
  const names = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.json'));
  return Object.fromEntries(names.sort().map((name) => [name, readFileSync(join(root, name), 'utf8')]));
}

/** A note here and the copy of it that hippo shared to the global store. */
function sharedNote(text: string): void {
  const mine = note(at.local, text);
  note(at.shared, mine.content, copyOf(mine, 'shared:alder'));
}

it("leaves another person's private summary over a note where it is, out of the undo file too", async () => {
  const summary = note(at.local, 'PRIVATE summary of the port rules', {
    tags: ['dag-summary'],
    dagLevel: 2,
    confidence: 'inferred',
    scope: 'personal:private:user:sam',
    owner: 'user:sam',
    originProject: null,
  });
  note(at.local, 'the port rule', { dagParentId: summary.id });
  await ok(remove('--apply'));
  expect(readEntry(at.local, summary.id)).not.toBeNull();
  expect(Object.values(undoFiles()).join()).not.toContain('PRIVATE');
});

it('says that the copies stay when the global step fails, and undoes what did go', async () => {
  sharedNote('the printer needs a badge');
  const before = await settled();
  onHandle(at.shared, (db) =>
    db.exec(`CREATE TRIGGER full BEFORE INSERT ON audit_log WHEN NEW.op = 'project_remove'
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`),
  );
  const stuck = await remove('--apply');
  expect(stuck.status).toBe(1);
  for (const words of ['disk full', 'copies in the global store stay', '--undo --apply', '--global --apply']) {
    expect(stuck.stderr).toContain(words);
  }
  expect(storeTables(at.local).memories).toEqual([]);
  expect(state()[1]).toEqual(before[1]);
  const again = await remove('--apply');
  expect([again.status, again.stderr]).toEqual([1, expect.stringContaining('hippo projects remove alder --global')]);
  await ok(undo());
  expect(await settled()).toEqual(before);
});

it('puts nothing back from a file whose removal the log does not have', async () => {
  note(at.local, 'the printer needs a badge');
  await ok(remove('--apply'));
  onHandle(at.local, (db) => db.exec('DELETE FROM audit_log'));
  const gone = await settled();
  const done = await undo();
  expect([done.status, done.stderr]).toEqual([1, expect.stringContaining('no record of that removal')]);
  expect(state()).toEqual(gone);
  expect(Object.keys(undoFiles())).toHaveLength(1);
});

it('brings back two removals of one name, and the second leaves the first file as it was', async () => {
  note(at.local, 'the printer needs a badge');
  const before = await settled();
  await ok(remove('--apply'));
  const first = undoFiles();
  note(at.local, 'the queue uses port 7002');
  await ok(remove('--apply'));
  const both = undoFiles();
  expect(Object.keys(both)).toHaveLength(2);
  expect(both).toMatchObject(first);
  expect(await ok(undo())).toContain('Brought back');
  expect((await settled())[0].tables.memories).toEqual(expect.arrayContaining(before[0].tables.memories ?? []));
  expect(storeTables(at.local).memories).toHaveLength(2);
});

it.each([
  ['in the project', []],
  ['in the global store only', ['--global']],
])('brings nothing back while a text of the removal is rejected %s', async (_where, flags) => {
  sharedNote('the printer needs a badge');
  note(at.local, 'the queue uses port 7002');
  const before = await settled();
  await ok(remove('--apply'));
  await ok(hippo('reject', '--value', 'the printer needs a badge', '--reason', 'wrong', ...flags));
  const rejected = await settled();
  const done = await undo();
  expect(done.status).toBe(1);
  expect(done.stderr).toContain('hippo unreject <digest>');
  expect(state()).toEqual(rejected);
  const root = flags.length > 0 ? at.shared : at.local;
  const digest = onHandle(root, (db) => String(db.prepare('SELECT digest FROM rejected_values').get()?.digest));
  await ok(hippo('unreject', digest, ...flags));
  await ok(undo());
  expect(await settled()).toEqual(before);
});

/** Makes another project folder with a store of its own and moves there. */
function goElsewhere(): string {
  const other = makeRoot('project-removal-other', { init: false });
  initTestStore(join(other, '.hippo'));
  process.chdir(other);
  return join(other, '.hippo');
}

it('runs an undo only in the folder of the removal, and names that folder elsewhere', async () => {
  sharedNote('the printer needs a badge');
  note(at.shared, 'the queue uses port 7002', { source: 'promoted:alder' });
  const before = await settled();
  await ok(remove('--apply'));
  await ok(remove('--global', '--apply'));
  const gone = await settled();
  const other = goElsewhere();
  for (const flags of [['--undo'], ['--undo', '--apply']]) {
    const done = await remove(...flags);
    expect([done.status, done.stdout]).toEqual([1, '']);
    expect(done.stderr).toContain('hippo projects remove alder --undo --apply');
    expect(done.stderr).toContain(basename(at.cwd));
  }
  expect(state()).toEqual(gone);

  // With a removal of its own, this folder takes that one back and says what it left.
  note(other, 'a note of the other folder');
  await ok(remove('--apply'));
  const partly = await undo();
  expect([partly.status, partly.stderr]).toEqual([1, expect.stringContaining(basename(at.cwd))]);
  expect(storeTables(other).memories).toHaveLength(1);
  expect(storeTables(at.local).memories).toEqual([]);

  process.chdir(at.cwd);
  await ok(undo());
  expect(await settled()).toEqual(before);
});
