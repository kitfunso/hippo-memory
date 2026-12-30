// What `hippo forget --person` tells a person, line by line, over real stores.
import { mkdirSync, readdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { handleAudit } from '../../src/surface/cli/audit.js';
import { NAME, NAMED, personWorld } from '../_helpers/person-world.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { onHandle } from '../_helpers/test-session.js';

const { world, add, forget, undo } = personWorld();

it.each<[string, string[], string]>([
  ['no --also', [], '? 1 more place says only "Anouk" or "Verhaeghe": add --also Anouk or --also Verhaeghe'],
  [
    'an address',
    ['anouk@example.com'],
    '? 1 more place says only "Anouk" or "Verhaeghe": add --also Anouk or --also Verhaeghe',
  ],
  ['one word of the name', ['Anouk'], '? 1 more place says only "Verhaeghe": add --also Verhaeghe'],
  [
    'a second name',
    ['Birch Alder'],
    '? 1 more place says only "Anouk" or "Verhaeghe" or "Birch" or "Alder": ' +
      'add --also Anouk or --also Verhaeghe or --also Birch or --also Alder',
  ],
])('the hint offers each word that it counted and that was not given: %s', async (_, also, hint) => {
  add(world.shop, NAMED);
  add(world.shop, 'the Verhaeghe contract ends in May');

  const { stdout } = await forget({ also }, null);

  expect(stdout.split('\n')).toContain(hint);
});

it('a key of a given id stops, and works again after the undo', async () => {
  onHandle(world.shop, (db) => createApiKey(db, { tenantId: 'default', label: 'laptop', ownerSubject: 'user:anouk' }));

  const gone = await forget({ also: ['user:anouk'] });
  const back = await undo();

  expect(gone.stdout).toContain('Stays, without the name\n  1 API key\n');
  expect(gone.stdout).toContain('  1 key of user:anouk: stops');
  expect(gone.stdout).toContain('✓ 1 key of user:anouk stopped');
  expect(back.stdout).toContain('  1 key that the delete stopped works again.');
});

it('hippo audit list shows the delete and the undo with counts and without the name', async () => {
  add(world.shop, NAMED);
  await forget();
  await undo();
  const { stdout } = await runInProcess(() =>
    handleAudit({ hippoRoot: world.shop, tenantId: 'default', args: ['list'], flags: {} }),
  );

  expect(stdout).toMatch(/ {2}forget_person {2}1 note, 0 records$/m);
  expect(stdout).toMatch(/ {2}undo {2}1 note, 0 records$/m);
  expect(stdout).not.toContain(NAME);
});

it('an older copy of a store with two companies stays, and the reply says where it is', async () => {
  add(world.shop, NAMED);
  add(world.shop, 'the staging box restarts at night', { tenantId: 'acme' });
  const copy = join(world.shop, 'backups', 'hippo-repair.db');
  mkdirSync(dirname(copy), { recursive: true });
  onHandle(world.shop, (db) => db.prepare('VACUUM INTO ?').run(copy));

  const { stdout } = await forget();

  expect(stdout).toContain('! 1 older copy of the store holds 2 or more companies.\n');
  expect(stdout).toContain(`  Hippo does not delete it. It is here:\n  ${copy}`);
});

it('the list shows a stored text on one line and without control characters', async () => {
  add(world.shop, `${NAMED}\u001b[2K\u001b[1A\u0007\u009b1m\nand more`);

  const { stdout } = await forget({}, null);

  expect(stdout.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
  expect(stdout).toContain(NAMED);
});

it('the question of the undo names the day of the delete where the person is', async () => {
  vi.stubEnv('TZ', 'Etc/GMT-14');
  add(world.shop, NAMED);
  await forget();
  const [folder] = readdirSync(join(world.home, 'undo'));
  renameSync(join(world.home, 'undo', folder!), join(world.home, 'undo', '2099-12-30T14-42-00.000'));

  expect((await undo('')).stdout).toContain('This brings back what you deleted on 31 December: ');
});
