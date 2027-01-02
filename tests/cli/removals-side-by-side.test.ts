// `hippo forget --person` beside `hippo projects remove`: each undo keeps to its own files, and a forgotten person stays out.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli.js';
import { NAMED, personWorld } from '../_helpers/person-world.js';
import { runInProcess } from '../_helpers/run-in-process.js';

const { world, add, texts, forget, undo, undoFiles } = personWorld();
const PLAIN = 'the queue uses port 7002';

async function hippo(...args: string[]) {
  const cwd = process.cwd();
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  process.chdir(dirname(world.shop));
  try {
    const done = await runInProcess(() => runCli(['node', 'hippo', ...args]));
    if (done.status !== 0) throw new Error(done.stderr);
    return done.stdout;
  } finally {
    process.chdir(cwd);
  }
}

const remove = () => hippo('projects', 'remove', 'alder', '--apply');
const bringBack = () => hippo('projects', 'remove', 'alder', '--undo', '--apply');

/** Every undo file with its bytes. */
const files = () =>
  undoFiles()
    .sort()
    .map((name) => [name, readFileSync(join(world.home, 'undo', name), 'utf8')]);

it('forget --undo and a project undo leave the files of each other alone', async () => {
  add(world.shop, PLAIN, { originProject: 'alder' });
  add(world.desk, NAMED);
  await forget();
  const forgotten = files();
  await remove();
  await bringBack();
  expect(files()).toEqual(forgotten);
  expect([texts(world.shop), texts(world.desk)]).toEqual([[PLAIN], []]);

  await remove();
  expect((await undo()).status).toBe(0);
  expect([texts(world.shop), texts(world.desk)]).toEqual([[], [NAMED]]);
  await bringBack();
  expect(texts(world.shop)).toEqual([PLAIN]);
});

it('brings no note back about a person who was forgotten after the removal', async () => {
  const { id } = add(world.shop, NAMED, { originProject: 'alder' });
  const joined = add(world.shop, 'the team settled on one plan', {
    originProject: 'alder',
    source: 'consolidation',
    parents: [id],
  });
  const copy = add(world.home, joined.content, {
    source: 'shared:alder',
    created: joined.created,
    originProject: 'alder',
  });
  add(world.home, 'one plan for every team', { source: 'consolidation', parents: [copy.id], originProject: null });
  await remove();
  expect((await forget()).stdout).toContain('undo file');

  await expect(bringBack()).rejects.toThrow('No removal of alder');
  expect([texts(world.shop), texts(world.home)]).toEqual([[], []]);
});

/** Each file of the home folder and the two projects with a byte of the name in it, database files too. */
const filesWithName = (): string[] =>
  [world.home, dirname(world.shop), dirname(world.desk)].flatMap((folder) =>
    readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((file) => /anouk|verhaeghe/i.test(readFileSync(file, 'latin1'))),
  );

it.each([
  ['after the notes came back', ['remove', 'undo', 'forget']],
  ['with no undo', ['remove', 'forget']],
  ['with the name only in another project', ['remove', 'forget'], () => world.desk],
])(
  'leaves no byte of a forgotten person but in the undo file of the forget, %s',
  async (_when, steps, other = () => world.shop) => {
    add(world.shop, PLAIN, { originProject: 'alder' });
    const { id, created } = add(world.shop, NAMED, { originProject: 'alder' });
    add(world.home, NAMED, { source: 'shared:alder', created });
    add(world.shop, 'the sign-off takes two days', { originProject: 'alder', extractedFrom: id });
    add(other(), `${NAMED}, every friday`);
    expect(filesWithName()).toContain(join(world.shop, 'hippo.db'));
    for (const step of steps) {
      if (step === 'remove') await remove();
      if (step === 'undo') await bringBack();
      if (step === 'forget') await forget();
    }
    expect(filesWithName().filter((file) => !file.startsWith(join(world.home, 'undo')))).toEqual([]);
    expect(files().filter(([, text]) => text.includes('"project":"alder"'))).toEqual([]);
    expect(texts(world.shop)).toEqual(steps.includes('undo') ? [PLAIN] : []);
  },
);
