// `hippo forget --undo` and the backup file of `hippo projects remove` never touch each other's files or deletes.
import { readFileSync, readdirSync, utimesSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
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
    expect(done.status, done.stderr).toBe(0);
    return done.stdout;
  } finally {
    process.chdir(cwd);
  }
}

/** Every file of the two commands with its bytes. */
const files = (folder: string) =>
  readdirSync(join(world.home, folder), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => [name, readFileSync(join(world.home, folder, name), 'utf8')]);

async function removeProject(): Promise<string> {
  const { backup } = JSON.parse(await hippo('projects', 'remove', 'alder', '--apply', '--json'));
  return backup;
}

it('a removal and its import leave the file of forget --undo alone, and the undo leaves theirs', async () => {
  add(world.shop, PLAIN, { originProject: 'alder' });
  add(world.desk, NAMED);
  await forget();
  const undoBytes = files('undo');
  const backup = await removeProject();
  const backupBytes = files('removed');
  await hippo('import', '--file', backup);
  expect(files('undo')).toEqual(undoBytes);
  expect([texts(world.shop), texts(world.desk)]).toEqual([[PLAIN], []]);

  expect((await undo()).status).toBe(0);
  expect(files('removed')).toEqual(backupBytes);
  expect([texts(world.shop), texts(world.desk)]).toEqual([[PLAIN], [NAMED]]);
});

it('forget --undo after a removal, and its 7-day clean-up, leave the backup file alone', async () => {
  add(world.shop, PLAIN, { originProject: 'alder' });
  add(world.desk, NAMED);
  const backup = await removeProject();
  await forget();
  const both = files('removed');
  const old = new Date(Date.now() - 8 * 86_400_000);
  for (const [folder, names] of [
    ['undo', undoFiles()],
    ['removed', both.map(([name]) => name!)],
  ] as const) {
    for (const name of names) utimesSync(join(world.home, folder, name), old, old);
  }
  await undo();
  expect(files('removed')).toEqual(both);
  expect(undoFiles()).toEqual([]);
  await hippo('import', '--file', backup);
  expect(texts(world.shop)).toEqual([PLAIN]);
});

it('a backup file does not bring back a note about a person who was forgotten since', async () => {
  add(world.shop, PLAIN, { originProject: 'alder' });
  add(world.shop, NAMED, { originProject: 'alder' });
  const backup = await removeProject();
  await hippo('import', '--file', backup);
  await forget();

  expect(await hippo('import', '--file', backup)).toContain('Left out 1 note that was forgotten or rejected since.');
  expect(texts(world.shop)).toEqual([PLAIN]);
});

it.each([
  ['the same store', () => world.shop],
  ['the global store', () => world.home],
])(
  'a backup file does not bring back a person forgotten before the import, with the name in %s',
  async (_in, other) => {
    add(world.shop, PLAIN, { originProject: 'alder' });
    const { id } = add(world.shop, NAMED, { originProject: 'alder' });
    add(world.shop, 'the sign-off takes two days', { originProject: 'alder', extractedFrom: id });
    const backup = await removeProject();
    add(other(), `${NAMED}, every friday`);
    await forget();

    const left = 'Left out 2 notes that were forgotten or rejected since.';
    expect(await hippo('import', '--file', backup, '--dry-run')).toContain(left);
    expect(await hippo('import', '--file', backup)).toContain(left);
    expect(texts(world.shop)).toEqual([PLAIN]);
  },
);

it('a backup file does not bring back the shared copy of a joined note about a forgotten person', async () => {
  add(world.shop, PLAIN, { originProject: 'alder' });
  const { id } = add(world.shop, NAMED, { originProject: 'alder' });
  const joined = add(world.shop, 'the team settled on one plan', {
    originProject: 'alder',
    source: 'consolidation',
    parents: [id],
  });
  add(world.home, joined.content, { source: 'shared:alder', created: joined.created, originProject: 'alder' });
  const backup = await removeProject();
  add(world.home, `${NAMED}, every friday`);
  await forget();

  await hippo('import', '--file', backup);
  expect([texts(world.shop), texts(world.home)]).toEqual([[PLAIN], []]);
});

it('forget --person names a backup file that holds the name', async () => {
  add(world.shop, NAMED, { originProject: 'alder' });
  await removeProject();

  const { stdout } = await forget();
  expect(stdout).toContain('removed/alder-');
  expect(stdout).toContain('An import of this file can bring the notes back.');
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
  ['after the notes were put back', ['remove', 'import', 'forget']],
  ['before the notes are put back', ['remove', 'forget', 'import']],
  ['with no import', ['remove', 'forget']],
  ['with no import and the name only in another project', ['remove', 'forget'], () => world.desk],
])(
  'leaves no byte of a forgotten person but in the backup file it names, %s',
  async (_when, steps, other = () => world.shop) => {
    add(world.shop, PLAIN, { originProject: 'alder' });
    const { id, created } = add(world.shop, NAMED, { originProject: 'alder' });
    add(world.home, NAMED, { source: 'shared:alder', created });
    add(world.shop, 'the sign-off takes two days', { originProject: 'alder', extractedFrom: id });
    add(other(), `${NAMED}, every friday`);
    expect(filesWithName()).toContain(join(world.shop, 'hippo.db'));
    let backup = '';
    let said = '';
    for (const step of steps) {
      if (step === 'remove') backup = await removeProject();
      if (step === 'import') await hippo('import', '--file', backup);
      if (step === 'forget') said = (await forget()).stdout;
    }
    // The undo file holds the notes for 7 days, as the forget says.
    expect(filesWithName().filter((file) => !file.startsWith(join(world.home, 'undo')))).toEqual([backup]);
    expect(said).toContain(`the file removed/${basename(backup)}\n`);
    expect(said).toContain('An import of this file can bring the notes back.');
    expect(texts(world.shop)).toEqual(steps.includes('import') ? [PLAIN] : []);
  },
);
