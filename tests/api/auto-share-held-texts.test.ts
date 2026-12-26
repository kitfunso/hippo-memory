// A sleep asks the global store about every row it could share, each time, so a row shared before must cost an index
// lookup and not a phrase search over the whole text index.
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { autoShareToGlobal } from '../../src/api/index.js';
import { getGlobalRoot } from '../../src/host/global-store.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { recordStatementsAsync } from '../_helpers/count-statements.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';

it('a row shared before is found without a search of the text index', async () => {
  const home = makeRoot('auto-share-held');
  vi.stubEnv('HIPPO_HOME', path.join(home, 'global'));
  const notes = [
    'the export job fails when the parcel table is locked',
    'retry the invoice call once before it raises an alarm',
    'the login page keeps the old session after a deploy',
  ];
  for (const note of notes) writeEntry(home, createMemory(note));
  const share = () => autoShareToGlobal(apiCtx(home), { minScore: 0, dryRun: false });
  expect((await share()).map((e) => e.content).sort()).toEqual([...notes].sort());

  const again = await recordStatementsAsync(share);
  expect(again.result).toEqual([]);
  expect(again.statements.filter((sql) => sql.includes('memories_fts MATCH'))).toEqual([]);

  // A text the global store does not hold is still searched for, as a merged row may hold it.
  writeEntry(home, createMemory('the barcode reader needs a new driver after the update'));
  const fresh = await recordStatementsAsync(share);
  expect(fresh.result.map((e) => e.content)).toEqual(['the barcode reader needs a new driver after the update']);
  expect(fresh.statements.filter((sql) => sql.includes('memories_fts MATCH'))).toHaveLength(1);
  expect(loadAllEntries(getGlobalRoot(), 'default')).toHaveLength(4);
});
