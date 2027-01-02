// What `hippo forget --person` tells a person, line by line, over real stores.
import { mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { mergedHeader, mergedText } from '../../src/base/util/same-text.js';
import { createApiKey } from '../../src/store/sqlite/keys/auth.js';
import { handleAudit } from '../../src/surface/cli/audit.js';
import { NAME, NAMED, personWorld } from '../_helpers/person-world.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { onHandle } from '../_helpers/test-session.js';

const { world, add, forget, undo } = personWorld();

it('names an unreadable file before asking even when no row matches', async () => {
  const copy = join(world.shop, 'backups', 'hippo-repair.db');
  mkdirSync(dirname(copy), { recursive: true });
  writeFileSync(copy, 'unreadable backup');
  const { stdout, asked } = await forget({}, '');
  expect(asked).toHaveLength(1);
  expect(stdout).toContain('This name is in 0 places.');
  expect(stdout).toContain('backups/hippo-repair.db could not be read');
});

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
  expect(gone.stdout).toContain('  1 key made by user:anouk, also for other people: stops');
  expect(gone.stdout).toContain('✓ 1 key made by user:anouk stopped');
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

it('names each column that was not changed, and the log', async () => {
  add(world.shop, NAMED);
  add(world.shop, 'the lamp is red', { originProject: '/work/anouk-verhaeghe' });
  onHandle(world.shop, (db) =>
    db
      .prepare(`INSERT INTO audit_log (ts, tenant_id, actor, op) VALUES ('2026-01-01', 'default', ?, 'recall')`)
      .run(NAME),
  );

  const { stdout } = await forget();

  expect(stdout).toContain('  Folder names, project names and ids in memories.origin_project: 1 row\n');
  expect(stdout).toContain('  The log of who did what\n');
});

it('the undo counts only the notes that have the id again', async () => {
  const notes = ['one', 'two', 'three'].map((text) => add(world.shop, text, { owner: 'user:anouk' }));
  await forget({ also: ['user:anouk'] });
  onHandle(world.shop, (db) => db.prepare(`UPDATE memories SET owner = 'user:birch' WHERE id = ?`).run(notes[0]!.id));

  const { stdout } = await undo();

  expect(stdout).toContain('✓ The id is back on 2 team notes.');
  expect(stdout).toContain('! Did not come back: 1 note.');
});

it('a note that stays and loses only a tag is no note of an id', async () => {
  const text = mergedText(mergedHeader(2), ['the staging box restarts at night', 'billing runs on tuesday']);
  add(world.shop, text, { source: 'consolidation', confidence: 'observed', tags: ['anouk-verhaeghe'] });

  expect((await forget()).stdout).toContain('✓ The name is out of 1 note that stays');
});
