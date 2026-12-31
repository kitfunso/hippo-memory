// Step 73 gives an existing store the table of deleted-note marks, and nothing else.
import { expect, it } from 'vitest';
import { forget } from '../../src/api/index.js';
import { getCurrentSchemaVersion, getSchemaVersion } from '../../src/db/index.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, openStoreAt } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';

it('a store of step 72 opens, keeps its rows and takes marks', async () => {
  const root = makeRoot('v73');
  const note = createMemory('Never deploy the Alder service on Friday');
  writeEntry(root, note);
  const old = openStoreAt(root);
  old.exec("DROP TABLE forgotten_values; UPDATE meta SET value = '72' WHERE key = 'schema_version'");
  const rows = () => {
    const db = openStoreAt(root);
    try {
      return {
        version: getSchemaVersion(db),
        ids: db.prepare('SELECT id FROM memories').all(),
        marks: db.prepare('SELECT tenant_id, root, words FROM forgotten_values').all(),
        keys: db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key = 'forgotten_values_key'").get(),
        floor: db.prepare("SELECT value FROM meta WHERE key = 'min_compatible_binary'").get(),
      };
    } finally {
      db.close();
    }
  };
  const floor = old.prepare("SELECT value FROM meta WHERE key = 'min_compatible_binary'").get();
  old.close();

  expect(rows()).toEqual({
    version: getCurrentSchemaVersion(),
    ids: [{ id: note.id }],
    marks: [],
    keys: { n: 0 },
    floor,
  });
  await forget(apiCtx(root), note.id);
  expect(rows()).toMatchObject({ ids: [], marks: [{ tenant_id: 'default', root: '', words: 7 }], keys: { n: 1 } });
});
